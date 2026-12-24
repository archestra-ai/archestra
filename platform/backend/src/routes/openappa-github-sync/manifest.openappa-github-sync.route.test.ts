import { ADMIN_ROLE_NAME } from "@archestra/shared";
import { HttpResponse, http, passthrough } from "msw";
import config from "@/config";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { useMswServer } from "@/test/msw";
import { registerRoutePermissions } from "@/test/route-permissions";
import routes from "./openappa-github-sync.routes";

// biome-ignore lint/correctness/useHookAtTopLevel: Vitest lifecycle fixture, not a React hook
const server = useMswServer();

describe("POST /api/openappa/github-app/manifest", () => {
  let app: FastifyInstanceWithZod;
  const original = {
    openappa: config.openappa.enabled,
    core: config.enterpriseFeatures.core,
  };

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    const organizationId = (await makeOrganization()).id;
    const user = await makeUser();
    await makeMember(user.id, organizationId, { role: ADMIN_ROLE_NAME });
    config.openappa.enabled = true;
    config.enterpriseFeatures.core = true;
    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      Object.assign(request, { user, organizationId });
    });
    registerRoutePermissions(app);
    await app.register(routes);
  });

  afterEach(async () => {
    config.openappa.enabled = original.openappa;
    config.enterpriseFeatures.core = original.core;
    await app.close();
  });

  const start = (owner: string, githubUrl = "https://github.com") =>
    app.inject({
      method: "POST",
      url: "/api/openappa/github-app/manifest",
      payload: { githubUrl, owner },
    });

  test("the manifest asks for the sync's permissions and the policy check's, whether or not self-service is on, never Administration", async () => {
    server.use(
      http.get("https://api.github.com/users/:login", ({ params }) =>
        HttpResponse.json({ login: params.login, type: "Organization" }),
      ),
    );
    const permissions = async () => {
      const started = await start("acme");
      expect(started.statusCode, started.body).toBe(200);
      return (
        JSON.parse(started.json().manifest) as {
          default_permissions: Record<string, string>;
        }
      ).default_permissions;
    };
    // Reading and proposing (Contents, Pull requests), the policy check on
    // pull requests (Checks) and the validation workflow setup writes and
    // keeps current (Workflows); Metadata comes with every App. The branch
    // ruleset that requires the check is the administrator's to import, so
    // no Administration, and self-service turned on later changes nothing.
    const expected = {
      contents: "write",
      pull_requests: "write",
      checks: "write",
      workflows: "write",
      metadata: "read",
    };
    expect(await permissions()).toEqual(expected);
    // Release 1.4: ARCHESTRA_OPENAPPA_SELF_SERVICE decides for every App,
    // and changes nothing about what the App asks for.
    config.openappa.selfService = "enabled";
    try {
      expect(await permissions()).toEqual(expected);
    } finally {
      config.openappa.selfService = "disabled";
    }
  });

  test("takes an organization GitHub hides behind its enterprise's sign-in", async () => {
    // Anonymous API reads of an Enterprise Managed Users organization get a
    // 404, as for a missing account; only its web profile tells them apart.
    const redirect = (location: string) => () =>
      new HttpResponse(null, { status: 302, headers: { location } });
    server.use(
      http.get("https://api.github.com/users/:login", () =>
        HttpResponse.json({ message: "Not Found" }, { status: 404 }),
      ),
      http.head(
        "https://github.com/managed-org",
        redirect(
          "https://github.com/enterprises/acme/sso?return_to=https%3A%2F%2Fgithub.com%2Fmanaged-org",
        ),
      ),
      http.head(
        "https://github.com/offsite-org",
        redirect("https://example.com/enterprises/acme/sso"),
      ),
      http.head(
        "https://github.com/no-such-org",
        () => new HttpResponse(null, { status: 404 }),
      ),
      http.head(
        "https://github.com/down-org",
        () => new HttpResponse(null, { status: 503 }),
      ),
    );

    const managed = await start("managed-org");
    expect(managed.statusCode, managed.body).toBe(200);
    expect(new URL(managed.json().url).pathname).toBe(
      "/organizations/managed-org/settings/apps/new",
    );

    for (const owner of ["no-such-org", "offsite-org"]) {
      const missing = await start(owner);
      expect(missing.statusCode, owner).toBe(400);
      expect(missing.json().error.message).toBe(
        `GitHub has no account named ${owner}.`,
      );
    }
    const unanswered = await start("down-org");
    expect(unanswered.statusCode).toBe(502);
    expect(unanswered.json().error.message).toBe(
      "GitHub didn't return the down-org account.",
    );
  });

  test("names the address when GitHub cannot be reached at it", async () => {
    server.use(
      // `fetch` itself refuses this port before it connects.
      http.get("https://github.example.test:6000/api/v3/users/:login", () =>
        passthrough(),
      ),
      // An address that moved: the server follows no redirect from it.
      http.get("https://old-github.example.test/api/v3/users/:login", () =>
        HttpResponse.redirect("https://github.example.test/", 301),
      ),
    );

    for (const host of [
      "github.example.test:6000",
      "old-github.example.test",
    ]) {
      const response = await start("acme", `https://${host}`);
      expect(response.statusCode, response.body).toBe(502);
      expect(response.json().error.message).toBe(
        `Couldn't reach GitHub at ${host}. Check the address, and that this server can connect to it.`,
      );
    }
  });
});
