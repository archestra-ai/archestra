import { generateKeyPairSync } from "node:crypto";
import { HttpResponse, http } from "msw";
import { describe, expect, test, vi } from "vitest";
import { useMswServer } from "@/test/msw";
import type { ConnectorCredentials, UpstreamListing } from "@/types";
import { getConnector } from "./registry";

// The real client of every source runs here; only the network is faked.
const server = useMswServer();

async function listUpstream(
  type: string,
  config: Record<string, unknown>,
  credentials: ConnectorCredentials = { email: "me@test.com", apiToken: "t" },
): Promise<UpstreamListing[]> {
  const connector = await getConnector(type);
  vi.spyOn(
    connector as unknown as { rateLimit: () => Promise<void> },
    "rateLimit",
  ).mockResolvedValue(undefined);
  const listings: UpstreamListing[] = [];
  for await (const listing of connector.listUpstream?.({
    config,
    credentials,
  }) ?? []) {
    listings.push(listing);
  }
  return listings;
}

const doc = (sourceId: string, metadata: Record<string, unknown> = {}) => ({
  sourceId,
  metadata,
});
const plain = (listings: UpstreamListing[]) =>
  listings.map(({ metadataFilter, sourceIds }) => ({
    metadataFilter,
    sourceIds,
  }));

describe("listUpstream", () => {
  test("Jira Cloud: ids alone, across pages, with no time limit", async () => {
    const bodies: Record<string, unknown>[] = [];
    server.use(
      http.get("https://acme.atlassian.net/_edge/tenant_info", () =>
        HttpResponse.json({ cloudId: "c" }),
      ),
      http.post(
        "https://acme.atlassian.net/rest/api/3/search/jql",
        async ({ request }) => {
          const body = (await request.json()) as Record<string, unknown>;
          bodies.push(body);
          return HttpResponse.json(
            body.nextPageToken
              ? { issues: [{ id: "2", key: "P-2" }], isLast: true }
              : { issues: [{ id: "1", key: "P-1" }], nextPageToken: "n" },
          );
        },
      ),
    );

    const listings = await listUpstream("jira", {
      jiraBaseUrl: "https://acme.atlassian.net",
      isCloud: true,
      projectKey: "P",
    });

    expect(listings).toEqual([
      { metadataFilter: {}, sourceIds: ["P-1", "P-2"] },
    ]);
    expect(bodies[0]).toMatchObject({ fields: ["id"], maxResults: 5000 });
    expect(bodies[0].jql).not.toContain("updated >=");
  });

  test("Jira Server: follows the page size the server really uses", async () => {
    const keys = Array.from({ length: 25 }, (_, i) => `P-${i + 1}`);
    server.use(
      http.post(
        "https://jira.test.com/rest/api/2/search",
        async ({ request }) => {
          const { startAt = 0 } = (await request.json()) as {
            startAt?: number;
          };
          return HttpResponse.json({
            startAt,
            total: keys.length,
            issues: keys
              .slice(startAt, startAt + 15)
              .map((key) => ({ id: key, key })),
          });
        },
      ),
    );

    const [listing] = await listUpstream("jira", {
      jiraBaseUrl: "https://jira.test.com",
      isCloud: false,
      projectKey: "P",
    });
    expect(listing.sourceIds).toEqual(keys);
  });

  test("Confluence Cloud follows cursors; Server follows offsets", async () => {
    const page = (request: Request, prefix: string, cloud: boolean) => {
      const url = new URL(request.url);
      expect(url.searchParams.get("cql")).not.toContain("lastModified >=");
      const second =
        url.searchParams.has("cursor") || Number(url.searchParams.get("start"));
      return HttpResponse.json(
        second
          ? {
              results: [{ id: `${prefix}1` }, { id: `${prefix}2` }],
              _links: {},
            }
          : {
              results: Array.from({ length: cloud ? 1 : 11 }, () => ({
                id: `${prefix}1`,
              })),
              _links: { next: "/rest/api/content/search?cursor=a%3D&limit=1" },
            },
      );
    };
    server.use(
      http.get("https://acme.atlassian.net/_edge/tenant_info", () =>
        HttpResponse.json({ cloudId: "c" }),
      ),
      http.get(
        "https://acme.atlassian.net/wiki/rest/api/content/search",
        ({ request }) => page(request, "c", true),
      ),
      http.get("https://wiki.test.com/rest/api/content/search", ({ request }) =>
        page(request, "s", false),
      ),
    );

    const cloud = await listUpstream("confluence", {
      confluenceUrl: "https://acme.atlassian.net",
      isCloud: true,
    });
    expect(new Set(cloud[0].sourceIds)).toEqual(new Set(["c1", "c2"]));
    const onPrem = await listUpstream("confluence", {
      confluenceUrl: "https://wiki.test.com",
      isCloud: false,
    });
    expect(onPrem[0].sourceIds).toEqual(["s1", "s2"]);
  });

  test("Asana: the tasks of every selected project", async () => {
    server.use(
      http.get("https://app.asana.com/api/1.0/projects/:gid", ({ params }) =>
        HttpResponse.json({
          data: { gid: params.gid, name: "x", workspace: { gid: "w" } },
        }),
      ),
      http.get(
        "https://app.asana.com/api/1.0/projects/:gid/tasks",
        ({ params, request }) =>
          HttpResponse.json(
            new URL(request.url).searchParams.has("offset")
              ? { data: [{ gid: `${params.gid}-b` }], next_page: null }
              : {
                  data: [{ gid: `${params.gid}-a` }],
                  next_page: { offset: "o" },
                },
          ),
      ),
    );
    expect(
      await listUpstream("asana", {
        workspaceGid: "w",
        projectGids: ["1", "2"],
      }),
    ).toEqual([
      {
        metadataFilter: {},
        sourceIds: ["task-1-a", "task-1-b", "task-2-a", "task-2-b"],
      },
    ]);
  });

  test("Linear: archived items still exist, trashed ones do not", async () => {
    server.use(
      http.post("https://api.linear.app/graphql", async ({ request }) => {
        const { query } = (await request.json()) as { query: string };
        expect(query).toContain("includeArchived: true");
        const nodes = query.includes("cycles(")
          ? [
              {
                id: "c1",
                archivedAt: "2026-01-01",
                autoArchivedAt: "2026-01-01",
              },
              { id: "c2", archivedAt: "2026-01-01", autoArchivedAt: null },
            ]
          : [
              { id: "a", trashed: null },
              { id: "b", trashed: true },
            ];
        return HttpResponse.json({
          data: {
            items: { pageInfo: { hasNextPage: false, endCursor: "e" }, nodes },
          },
        });
      }),
    );
    expect(
      await listUpstream("linear", {
        includeProjects: true,
        includeCycles: true,
      }),
    ).toEqual([
      { metadataFilter: { kind: "issue" }, sourceIds: ["a"] },
      { metadataFilter: { kind: "project" }, sourceIds: ["linear-project-a"] },
      { metadataFilter: { kind: "cycle" }, sourceIds: ["linear-cycle-c1"] },
    ]);
  });

  test("Notion: looks up each page that search left out", async () => {
    server.use(
      http.post("https://api.notion.com/v1/search", () =>
        HttpResponse.json({
          results: [{ object: "page", id: "listed" }],
          has_more: false,
          next_cursor: null,
        }),
      ),
      http.get("https://api.notion.com/v1/pages/:id", ({ params }) =>
        params.id === "gone"
          ? HttpResponse.json({ code: "object_not_found" }, { status: 404 })
          : HttpResponse.json({
              id: params.id,
              in_trash: params.id === "trash",
            }),
      ),
    );
    const [listing] = await listUpstream("notion", {});
    expect(listing.sourceIds).toEqual(["listed"]);
    expect(
      await listing.confirmDeleted?.([
        doc("gone"),
        doc("trash"),
        doc("unlisted"),
      ]),
    ).toEqual(["gone", "trash"]);
  });

  test("Outline: published documents of every page", async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `d${i}`);
    server.use(
      http.post(
        "https://outline.test.com/api/documents.list",
        async ({ request }) => {
          const { offset, limit, statusFilter } = (await request.json()) as {
            offset: number;
            limit: number;
            statusFilter: string[];
          };
          expect(statusFilter).toEqual(["published"]);
          return HttpResponse.json({
            data: ids.slice(offset, offset + limit).map((id) => ({ id })),
            pagination: { offset, limit, nextPath: "/next" },
          });
        },
      ),
    );
    const [listing] = await listUpstream("outline", {
      outlineUrl: "https://outline.test.com",
    });
    expect(listing.sourceIds).toEqual(ids);
  });

  test("ServiceNow: reads on past records that access rules hide", async () => {
    const queries: string[] = [];
    server.use(
      http.get(
        "https://acme.service-now.com/api/now/table/:table",
        ({ request }) => {
          const query =
            new URL(request.url).searchParams.get("sysparm_query") ?? "";
          queries.push(query);
          const second = query.includes("sys_id>");
          return HttpResponse.json(
            { result: [{ sys_id: second ? "b" : "a" }] },
            { headers: { "X-Total-Count": second ? "200" : "1200" } },
          );
        },
      ),
    );
    expect(
      await listUpstream("servicenow", {
        instanceUrl: "https://acme.service-now.com",
        states: ["1"],
      }),
    ).toEqual([
      { metadataFilter: { kind: "incident" }, sourceIds: ["a", "b"] },
    ]);
    // The initial-import window is not a deletion.
    expect(queries).toEqual([
      "state=1^ORDERBYsys_id",
      "state=1^sys_id>a^ORDERBYsys_id",
    ]);
  });

  test("ServiceNow: refuses a listing whose whole page is hidden", async () => {
    server.use(
      http.get("https://acme.service-now.com/api/now/table/:table", () =>
        HttpResponse.json(
          { result: [] },
          { headers: { "X-Total-Count": "5000" } },
        ),
      ),
    );
    await expect(
      listUpstream("servicenow", {
        instanceUrl: "https://acme.service-now.com",
      }),
    ).rejects.toThrow("hid a whole page");
  });

  test("GitHub: confirms deleted and transferred issues one by one", async () => {
    const api = "https://ghe.test.com/api/v3";
    server.use(
      http.get(`${api}/repos/:owner/:repo`, ({ params }) =>
        HttpResponse.json({ default_branch: "main", name: params.repo }),
      ),
      http.get(`${api}/repos/o/:repo/issues`, ({ params }) =>
        params.repo === "no-issues"
          ? HttpResponse.json({}, { status: 404 })
          : HttpResponse.json([{ number: 1 }, { number: 2, pull_request: {} }]),
      ),
      http.get(`${api}/repos/o/r/issues/:number`, ({ params }) =>
        params.number === "3"
          ? HttpResponse.json({}, { status: 410 })
          : HttpResponse.json({
              repository_url: `${api}/repos/o/${params.number === "4" ? "other" : "r"}`,
            }),
      ),
    );
    const listings = await listUpstream("github", {
      githubUrl: api,
      owner: "o",
      repos: ["no-issues", "r"],
      includeIssues: true,
      includePullRequests: true,
    });
    expect(plain(listings)).toEqual([
      {
        metadataFilter: { repo: "o/r", kind: "issue" },
        sourceIds: ["r#1", "r#2"],
      },
      {
        metadataFilter: { repo: "o/r", kind: "pr" },
        sourceIds: ["r#1", "r#2"],
      },
    ]);
    expect(
      await listings[0].confirmDeleted?.([doc("r#3"), doc("r#4"), doc("r#5")]),
    ).toEqual(["r#3", "r#4"]);
  });

  test("GitLab: confirms deleted issues and merge requests", async () => {
    const api = "https://gitlab.test.com/api/v4";
    server.use(
      http.get(`${api}/projects/42`, () =>
        HttpResponse.json({
          id: 42,
          name: "p",
          path_with_namespace: "g/p",
          web_url: "https://gitlab.test.com/g/p",
        }),
      ),
      http.get(`${api}/projects/42/:kind`, () =>
        HttpResponse.json([{ iid: 1 }]),
      ),
      http.get(`${api}/projects/42/:kind/:iid`, ({ params }) =>
        params.iid === "3"
          ? HttpResponse.json({ message: "404 Not found" }, { status: 404 })
          : HttpResponse.json({ iid: Number(params.iid) }),
      ),
    );
    const listings = await listUpstream("gitlab", {
      gitlabUrl: "https://gitlab.test.com",
      projectIds: [42],
    });
    expect(plain(listings)).toEqual([
      {
        metadataFilter: { project: "g/p", kind: "issue" },
        sourceIds: ["g/p#issue-1"],
      },
      {
        metadataFilter: { project: "g/p", kind: "merge_request" },
        sourceIds: ["g/p#mr-1"],
      },
    ]);
    for (const { confirmDeleted } of listings) {
      expect(
        await confirmDeleted?.([
          doc("two", { iid: 2 }),
          doc("three", { iid: 3 }),
        ]),
      ).toEqual(["three"]);
    }
  });

  test("Zendesk: published articles, from the beginning", async () => {
    server.use(
      http.post("https://acme.zendesk.com/oauth/tokens", () =>
        HttpResponse.json({ access_token: "a" }),
      ),
      http.get(
        "https://acme.zendesk.com/api/v2/help_center/incremental/articles.json",
        ({ request }) => {
          expect(new URL(request.url).searchParams.get("start_time")).toBe("0");
          return HttpResponse.json({
            articles: [
              { id: 1, draft: false },
              { id: 2, draft: true },
            ],
          });
        },
      ),
    );
    const [listing] = await listUpstream("zendesk", {
      zendeskUrl: "https://acme.zendesk.com",
      clientId: "c",
      includeHelpCenterArticles: true,
    });
    expect(listing.metadataFilter).toEqual({ kind: "article" });
    expect(listing.sourceIds).toHaveLength(1);
  });

  test("Dropbox: every file under the root", async () => {
    const file = (id: string) => ({
      ".tag": "file",
      id,
      name: `${id}.md`,
      path_lower: `/${id}.md`,
      path_display: `/${id}.md`,
    });
    server.use(
      http.post("https://api.dropboxapi.com/2/users/get_current_account", () =>
        HttpResponse.json({ account_id: "a" }),
      ),
      http.post("https://api.dropboxapi.com/2/files/list_folder", () =>
        HttpResponse.json({
          entries: [file("id:1"), { ".tag": "folder", id: "id:f", name: "f" }],
          cursor: "c",
          has_more: true,
        }),
      ),
      http.post("https://api.dropboxapi.com/2/files/list_folder/continue", () =>
        HttpResponse.json({
          entries: [file("id:2")],
          cursor: "d",
          has_more: false,
        }),
      ),
    );
    expect(await listUpstream("dropbox", {})).toEqual([
      { metadataFilter: {}, sourceIds: ["id:1", "id:2"] },
    ]);
  });

  test("Google Drive: refuses a listing marked incomplete", async () => {
    let incompleteSearch = false;
    server.use(
      http.get("https://www.googleapis.com/drive/v3/files", ({ request }) => {
        const q = new URL(request.url).searchParams.get("q");
        expect(q).toContain("trashed = false");
        expect(q).not.toContain("modifiedTime");
        return HttpResponse.json({ incompleteSearch, files: [{ id: "f1" }] });
      }),
    );
    expect(await listUpstream("gdrive", {})).toEqual([
      { metadataFilter: {}, sourceIds: ["f1"] },
    ]);
    incompleteSearch = true;
    await expect(listUpstream("gdrive", {})).rejects.toThrow("incomplete");
  });

  test("Google Drive: an unreadable domain user keeps their own files", async () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    server.use(
      http.post("https://oauth2.googleapis.com/token", async ({ request }) => {
        const body = await request.formData().catch(() => null);
        const jwt = String(body?.get("assertion") ?? "");
        const { sub } = JSON.parse(
          Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString() || "{}",
        );
        return HttpResponse.json({ access_token: sub, expires_in: 3600 });
      }),
      http.get("https://www.googleapis.com/drive/v3/drives", () =>
        HttpResponse.json({ drives: [] }),
      ),
      http.get("https://admin.googleapis.com/admin/directory/v1/users", () =>
        HttpResponse.json({
          users: [{ primaryEmail: "ok@a.com" }, { primaryEmail: "bad@a.com" }],
        }),
      ),
      http.get("https://www.googleapis.com/drive/v3/files", ({ request }) =>
        request.headers.get("authorization")?.includes("bad@a.com")
          ? HttpResponse.json({ error: { code: 403 } }, { status: 403 })
          : HttpResponse.json({ files: [{ id: "f1" }] }),
      ),
    );
    const [listing] = await listUpstream(
      "gdrive",
      {
        authMode: "service_account_delegated",
        delegatedAdminEmail: "ok@a.com",
      },
      {
        email: "ok@a.com",
        apiToken: JSON.stringify({
          type: "service_account",
          client_email: "sa@p.iam.gserviceaccount.com",
          private_key: privateKey,
          token_uri: "https://oauth2.googleapis.com/token",
        }),
      },
    );
    expect(listing.sourceIds).toEqual(["f1"]);
    expect(
      await listing.confirmDeleted?.([
        doc("mine", { owners: ["OK@a.com"] }),
        doc("theirs", { owners: ["bad@a.com"] }),
        doc("in-shared-drive"),
      ]),
    ).toEqual(["mine", "in-shared-drive"]);
  });

  test("Web crawler: a page is gone only when its address says so", async () => {
    server.use(
      http.get("https://docs.test.com/:page", ({ params }) =>
        HttpResponse.text("", {
          status:
            params.page === "gone" ? 404 : params.page === "sso" ? 302 : 200,
        }),
      ),
    );
    const [listing] = await listUpstream("web_crawler", {
      startUrl: "https://docs.test.com/",
      allowPrivateNetwork: true,
    });
    expect(
      await listing.confirmDeleted?.([
        doc("1", { fetchedUrl: "https://docs.test.com/gone" }),
        doc("2", { fetchedUrl: "https://docs.test.com/unlinked" }),
        doc("3", { fetchedUrl: "https://docs.test.com/sso" }),
        doc("4", { fetchedUrl: "https://elsewhere.test.com/gone" }),
        doc("5"),
      ]),
    ).toEqual(["1"]);
  });
});
