---
title: Upgrade from v1.4 to v1.5
description: What v1.5 changes for your deployment, and the steps to upgrade from v1.4 with Helm or Docker
order: 11
draft: true
---

<!-- Check docs writer skill at .agents/skills/archestra-docs-writer/SKILL.md -->

<!-- Draft: `draft: true` keeps this page off the docs site. Add each operator-facing v1.5 change here as it lands on main. Before 1.5.0, finish the page with the archestra-upgrade-guide skill and remove `draft: true`. Renaming/deleting this file? Add a redirect in docs/redirects.json. -->

## Helm Values

A v1.4 values file renders with the v1.5 chart, but these keys need changes:

- `archestra.runAsNonRoot`: the web, worker, and migration pods run as UID 10001 by default. Before you upgrade, run `chown -R 10001` on file-storage and diagnostics volumes on NFS or `hostPath`: Kubernetes regroups other volume types for you. On OpenShift, set it to `false`, so its restricted SCC assigns the UID. To keep running as root, set it to `false` and set `archestra.podSecurityContext.runAsUser` to `0`: the `-slim` image runs as UID 10001 on its own.
- `archestra.imageVariant`: the chart runs `archestra/platform:<version>-slim`, which has no bundled PostgreSQL or quickstart tooling. If you mirror images, mirror the `-slim` tag. If you pin `archestra.imageTag` to a release before 1.5.0, set this to `""`: those releases have no `-slim` image.
- `archestra.readOnlyRootFilesystem`: with `archestra.runAsNonRoot`, the platform containers' root filesystem is read-only by default. The chart mounts an `emptyDir` at `/tmp`, `/run/archestra`, `/app/data`, and `/home/archestra`. If you run a custom image or command that writes anywhere else, mount a volume at that path with `archestra.extraVolumes` and `archestra.extraVolumeMounts`, or set this value to `false`.

## Ports

One server now answers the web app, the API, and the gateways on port 3000. v1.4 ran a separate web server on 3000 and served the API on 9000.

- Port 9000 still reaches the same server, in the container and on the chart's Service, so existing ingress rules, clients, and `docker run -p 9000:9000` commands keep working. It is deprecated: move them to 3000.
- Worker pods serve the API and their metrics on 3000. The chart's `prometheus.io/port` annotation on worker pods changes from `9000` to `3000`; a scrape config that names 9000 keeps working until the port is removed.
- [`ARCHESTRA_INTERNAL_API_BASE_URL`](/docs/admin/deployment/configuration#ARCHESTRA_INTERNAL_API_BASE_URL) no longer sets the API port. [`ARCHESTRA_PORT`](/docs/admin/deployment/configuration#ARCHESTRA_PORT) does.

## APIs

Auto Routing's past sessions now serve every router that reads them, so two calls changed:

- [`DELETE /api/auto-routing/backfill/{id}`](/docs/reference/api/llm-proxy/auto-routing#tag/auto-routing/DELETE/api/auto-routing/backfill/{id}) replaces the old cancel call without an id. Pass the id of the job to stop and, as the `phase` query parameter, the phase you saw it in (`scan` or `score`); a call for a job that is no longer running in that phase returns `404`. [`POST /api/auto-routing/backfill/score`](/docs/reference/api/llm-proxy/auto-routing#tag/auto-routing/POST/api/auto-routing/backfill/score) pays with the organization-wide Jev key and refuses a run, with `400`, while there is none.
- Router responses carry `learnFromPastSessions` and `readsPastSessions` in place of `usesPastSessions`. The upgrade keeps learning on for the router that read past sessions before, and off for the others. Routers created through the API learn from past sessions unless `learnFromPastSessions: false` is passed; a router a v1.4 process creates while the upgrade runs starts with learning off.

The Adoption API is removed, along with the **Adoption** page. If a script reads [`GET /api/connected-clients/adoption`](/docs/reference/api/apps) or its `usage` endpoint, switch it to [`GET /api/statistics/agent-usage`](/docs/insights/costs#agent-usage), which returns requests, tool calls, tokens, and spend for agents and external clients, grouped by `day`, `agent`, `kind`, `source`, or `userId`. It needs [`usage:read`](/docs/reference/permissions#usage:read).

The `llmCost` permission is renamed [`usage`](/docs/reference/permissions#usage:read). Custom roles are updated for you. Update any automation that creates or edits roles through the API and names `llmCost`.
