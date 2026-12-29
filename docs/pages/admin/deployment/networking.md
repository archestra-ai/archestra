---
title: Networking
description: Configure public endpoints, streaming, and workload network isolation
order: 5
---

<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

Give users and clients an HTTPS endpoint, then configure the routes and public URLs to match it.

## Public URLs and Ingress

One server answers the web app, the API, and the gateways, all on port **3000**.

1. Configure DNS and TLS for your Archestra host.
2. Set [`ARCHESTRA_FRONTEND_URL`](/docs/admin/deployment/configuration#ARCHESTRA_FRONTEND_URL) to the public UI URL and [`ARCHESTRA_API_BASE_URL`](/docs/admin/deployment/configuration#ARCHESTRA_API_BASE_URL) to every public backend or gateway URL. API base URLs accept a comma-separated list. Use `https://` even when TLS terminates at a load balancer.
3. Route every path of the host to Service port **3000**.
4. [Connect a client](/docs/get-started/connect) through the public endpoint and test a streaming model request and an MCP tool call.

Terraform model-pool writes check `/openapi.json` before sending changes. Verify `curl -i https://archestra.example.com/openapi.json` returns HTTP 200 and an OpenAPI JSON document. If this returns HTML or a 404, check that the host's rules reach Archestra.

Gateway OAuth discovery uses the configured public URLs. An unconfigured host falls back to the request scheme, which can advertise HTTP behind a TLS-terminating proxy. [`ARCHESTRA_TRUST_PROXY`](/docs/admin/deployment/configuration#ARCHESTRA_TRUST_PROXY) does not change that rule.

If a reverse proxy requires sign-in, let `/connect.md`, `/llms.txt`, and setup endpoints under `/api/client-connections` and `/api/connection-setups/script` load without a browser session. Also allow `/v1/connection-instructions` through; it checks the installation credential and current access itself.

## Post-Quantum TLS

Traffic recorded today can be decrypted years later, once a quantum computer can break today's key exchange. The hybrid `X25519MLKEM768` key exchange in TLS 1.3 closes that gap.

Archestra offers it first on the connections it opens: to model providers, MCP servers, identity providers, and PostgreSQL. So does the `archestra` program on users' computers. A server that lacks it gets the classical key exchange, so nothing breaks.

Two parts are yours:

- **Ingress:** Archestra does not terminate TLS, so your ingress or load balancer decides what browsers and clients get. Turn on TLS 1.3 with `X25519MLKEM768` there, then check it with OpenSSL 3.5 or later:

  ```bash
  openssl s_client -connect archestra.example.com:443 -tls1_3 -groups X25519MLKEM768 </dev/null
  ```

  A ready endpoint prints `Negotiated TLS1.3 group: X25519MLKEM768`.

- **Encrypted chats:** use an ML-KEM-1024 [escrow key](/docs/admin/content-encryption#key-escrow).

Sign-in tokens keep their classical signatures (RS256). A recorded token is no use once it expires, and identity providers cannot verify post-quantum signatures yet.

## Public Webhook Endpoints

Archestra's web app and APIs can stay on your private network. A few integrations call Archestra from the internet, so expose their webhook paths and nothing else.

| Integration | Path the internet must reach | When |
| --- | --- | --- |
| [Microsoft Teams](/docs/agents/triggers-and-channels/ms-teams) | `/api/webhooks/chatops/ms-teams` | Always |
| [Slack](/docs/agents/triggers-and-channels/slack#incoming-connections) | `/api/webhooks/chatops/slack` | Webhook Mode only. Socket Mode, the default, needs none. |
| [Outlook email](/docs/agents/triggers-and-channels/email) | `/api/webhooks/incoming-email` | Always |
| [Jira](/docs/agents/triggers-and-channels/jira#receive-webhooks-instead) | `/api/webhooks/chatops/jira` | Only when you receive webhooks. Polling needs none. |
| [Webhook triggers](/docs/agents/triggers-and-channels/webhook-triggers) | `/api/webhooks/triggers/` | When a sender outside your network posts to one |
| [Telegram](/docs/agents/triggers-and-channels/telegram) | None | Never |

Expose them in one of these ways:

- **Webhook host:** give a separate public host an ingress that routes only `/api/webhooks` to port 3000. Set [`ARCHESTRA_CHATOPS_WEBHOOK_BASE_URL`](/docs/admin/deployment/configuration#ARCHESTRA_CHATOPS_WEBHOOK_BASE_URL) to it, so new Slack apps and the Jira **Webhook URL** use that host. For Outlook, use the same host in [`ARCHESTRA_AGENTS_INCOMING_EMAIL_OUTLOOK_WEBHOOK_URL`](/docs/admin/deployment/configuration#ARCHESTRA_AGENTS_INCOMING_EMAIL_OUTLOOK_WEBHOOK_URL).
- **Public endpoints port:** [`ARCHESTRA_PUBLIC_ENDPOINTS_PORT`](/docs/admin/deployment/configuration#ARCHESTRA_PUBLIC_ENDPOINTS_PORT) serves only the Teams endpoint, the image links in its messages, the incoming email endpoint and webhook trigger URLs on a port of its own. In Helm, set `archestra.publicEndpointsPort`, which also adds the port to the Service.
- **Local instance:** set [`ARCHESTRA_NGROK_AUTH_TOKEN`](/docs/admin/deployment/configuration#ARCHESTRA_NGROK_AUTH_TOKEN) to open an ngrok tunnel on startup. The tunnel exposes the whole backend API, so use it only for development. For Teams, also set [`ARCHESTRA_NGROK_DOMAIN`](/docs/admin/deployment/configuration#ARCHESTRA_NGROK_DOMAIN): the endpoint registered in Azure breaks when the domain changes.

### Allow Only Known Senders

Archestra checks that each request really comes from its sender. For a second layer, put these paths behind a web application firewall, such as [Google Cloud Armor](https://docs.cloud.google.com/armor/docs/security-policy-overview), [AWS WAF](https://docs.aws.amazon.com/waf/latest/developerguide/waf-rule-statement-type-ipset-match.html), [Azure WAF](https://learn.microsoft.com/en-us/azure/web-application-firewall/overview) or [Cloudflare WAF](https://developers.cloudflare.com/waf/custom-rules/). Allow each path only from its sender's published addresses:

- **Microsoft Teams:** [Microsoft 365 ranges](https://learn.microsoft.com/en-us/microsoft-365/enterprise/urls-and-ip-address-ranges), ID 12.
- **Outlook email:** [Microsoft Graph Change Notifications ranges](https://learn.microsoft.com/en-us/microsoft-365/enterprise/additional-office365-ip-addresses-and-urls).
- **Jira:** [Atlassian's outgoing ranges](https://support.atlassian.com/organization-administration/docs/ip-addresses-and-domains-for-atlassian-cloud-products/).
- **Webhook triggers:** the ranges in your sender's own documentation.

Leave `/api/webhooks/chatops/ms-teams/images/` open to any address: it serves the images in Teams messages, through signed links that expire. Do the same for a sender that publishes no addresses. Ranges change, so check them from time to time.

## Streaming Timeouts

Set the ingress response timeout long enough for model responses. If your load balancer's backend idle-connection timeout exceeds Archestra's keep-alive timeout, raise [`ARCHESTRA_HTTP_KEEP_ALIVE_TIMEOUT_MS`](/docs/admin/deployment/configuration#ARCHESTRA_HTTP_KEEP_ALIVE_TIMEOUT_MS) above it.

## MCP Apps Sandbox

Production apps that need persistent browser storage require a sandbox domain. Without one, apps use an opaque iframe origin.

1. Choose a domain such as `mcp.example.com`.
2. Create wildcard DNS and TLS for `*.mcp.example.com`.
3. Route that wildcard host to port 3000.
4. Set [`ARCHESTRA_MCP_SANDBOX_DOMAIN=mcp.example.com`](/docs/admin/deployment/configuration#ARCHESTRA_MCP_SANDBOX_DOMAIN).
5. Open an app and confirm it renders through its sandbox host.

Allowed embedding origins follow [`ARCHESTRA_FRONTEND_URL`](/docs/admin/deployment/configuration#ARCHESTRA_FRONTEND_URL) and [`ARCHESTRA_AUTH_ADDITIONAL_TRUSTED_ORIGINS`](/docs/admin/deployment/configuration#ARCHESTRA_AUTH_ADDITIONAL_TRUSTED_ORIGINS). Local instances use `localhost` and `127.0.0.1` without a sandbox domain.

## Allow Backend Egress

If you restrict the backend's outbound traffic, allow each model provider's endpoint, listed under [LLM Provider Configuration](/docs/admin/deployment/configuration#llm-providers). A ChatGPT subscription needs [its own hosts](/docs/llm-proxy/providers#chatgpt-subscription-egress).

## Turn On Network Policy Enforcement

<span id="enforce-workload-egress"></span>

[Network egress policies](/docs/admin/environments#network-egress-policies) work only when your Kubernetes cluster enforces them. Creating a policy alone does not prevent MCP servers, agents, and code sandboxes from reaching an address that the policy blocks. If your cluster does not enforce policies, the sidebar shows **Network policy not enforced**.

Plain Kubernetes [`NetworkPolicy`](https://kubernetes.io/docs/concepts/services-networking/network-policies/) allows only IP/CIDR ranges. To enforce domain rules, for example to allow calling `api.github.com`, you need an FQDN policy provider. The table below shows which FQDN policy provider can be configured in different Kubernetes clusters.

| Cluster | IP/CIDR enforcement | Domain enforcement |
| --- | --- | --- |
| [EKS Auto Mode](https://docs.aws.amazon.com/eks/latest/userguide/auto-net-pol.html) | Kubernetes NetworkPolicy, when enabled | AWS ApplicationNetworkPolicy with the Auto Mode Network Policy Controller. DNS rules apply to Auto Mode EC2 workloads. |
| [EKS with AWS VPC CNI](https://docs.aws.amazon.com/eks/latest/userguide/cni-network-policy.html) | Kubernetes NetworkPolicy, when enabled | Not supported outside Auto Mode DNS policies. |
| [AKS](https://learn.microsoft.com/en-us/azure/aks/use-network-policies) | Kubernetes NetworkPolicy, when enabled | CiliumNetworkPolicy when its CRD is available. |
| [GKE](https://cloud.google.com/kubernetes-engine/docs/how-to/fqdn-network-policies) | Kubernetes NetworkPolicy, when enabled | FQDNNetworkPolicy with Dataplane V2 and FQDN policy enabled. |
| [Cilium clusters](https://docs.cilium.io/en/latest/security/dns/) | Kubernetes or Cilium policy | CiliumNetworkPolicy. |

A network policy also blocks DNS lookups. Without DNS, an MCP server can't turn `api.github.com` into an address, so Archestra adds an exception to every policy: lookups to the cluster's DNS server are allowed.

Normally, the exception points at the DNS server by its pod label. On EKS Auto Mode, the network policy doesn't support pod labels, so the exception must contain the IP address of the DNS server. Archestra normally finds this address by itself. If it can't, it adds no DNS lookup exception to the policy, and lookups fail. To fix it, set the address yourself in the Helm value `archestra.orchestrator.kubernetes.clusterDnsIps`: see [Helm DNS discovery](/docs/admin/deployment/helm#dns-discovery).
