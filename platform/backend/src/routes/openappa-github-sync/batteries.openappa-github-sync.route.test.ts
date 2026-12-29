import { createHash } from "node:crypto";
import { ADMIN_ROLE_NAME } from "@archestra/shared";
import { and, eq } from "drizzle-orm";
import { HttpResponse, http } from "msw";
import { vi } from "vitest";
import config from "@/config";
import db, { schema } from "@/database";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import GuardrailsPolicyModel from "@/models/guardrails-policy";
import OpenAppaBatteryPackageModel from "@/models/openappa-battery-package";
import OpenAppaCredentialBindingModel from "@/models/openappa-credential-binding";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import { openappaBatteriesService } from "@/openappa/batteries";
import { sandboxRuntimeService } from "@/sandbox-runtime/sandbox-runtime-service";
import { createGitlabToken } from "@/services/git-credentials";
import { openappaRepositoryIncludes } from "@/services/openappa-github-access";
import { syncAppaGithubPolicy } from "@/services/openappa-github-sync";
import { beforeEach, describe, expect, test } from "@/test";
import { FakeGitlab } from "@/test/fake-gitlab";
import { useMswServer } from "@/test/msw";
import { registerRoutePermissions } from "@/test/route-permissions";
import { ApiError } from "@/types";
import routes from "./openappa-github-sync.routes";

const server = useMswServer();
const REPO = "example/policies";
const GITLAB = "https://gitlab.example.test";
const TOKEN = "glpat-test-token";
const INCLUDE = "batteries/*/appa.toml";
const NOTES_KEY = "APPA_PROVIDER_NOTES_KEY";
/** The folder the policy is kept in, so every path is relative to it. */
const FOLDER = "guardrails";

/** The servers the batteries are attached to. */
const ALIASES = `[aliases.mcp]
notes = ["notes"]
memos = ["memos"]
`;

const root = `include = ["${INCLUDE}"]

[policy]
version = 2

${ALIASES}
[[policy.tool]]
name = "read"
delta = {}
`;

const manifest = (name: string, extra = "") =>
  `schema = 1\nname = "${name}"\ndescription = "Rules for ${name}"\n\n[battery]\npolicy = "appa.toml"\nhosts = ["claude-code"]\nnamespaces = ["${name}"]\n${extra}`;
const rules = (name: string, trust: string, tool = "read_note") =>
  `[policy]\nversion = 2\n\n[[policy.tool]]\nname = "mcp/${name}/${tool}"\ndelta = { trust = "${trust}", audience = ["internal"] }\n`;
/** A battery with rules alone. */
const battery = (name: string, trust = "suspicious") => ({
  [`batteries/${name}/appa-package.toml`]: manifest(name),
  [`batteries/${name}/appa.toml`]: rules(name, trust),
});
/** A battery whose script reads a key. */
const scripted = (script: string) => ({
  "batteries/notes/appa-package.toml": manifest(
    "notes",
    'helpers = ["label.py"]\n',
  ),
  "batteries/notes/appa.toml": `${rules("notes", "suspicious", "list_notes")}
[[policy.annotator]]
name = "notes.reader"
ranks = ["suspicious", "trusted"]
audiences = ["internal"]
marks = []

[[policy.tool]]
name = "mcp/notes/read_note"
annotator = "notes.reader"

[externals.annotators."notes.reader"]
command = ["python3", "label.py"]
token_env = "${NOTES_KEY}"
`,
  "batteries/notes/label.py": script,
});

/** One Git host holding the policy repository, whose branch moves by whole trees. */
type Host = {
  source: Record<string, unknown>;
  /**
   * Make `files`, relative to the policy's folder, the branch's tip; those in
   * `links` are links, not regular files.
   */
  commit(files: Record<string, string>, links?: Links): void;
  /** Answer 404 for the folders and the commits, as for a repository out of reach. */
  hide(): void;
};

type Links = Record<string, "submodule" | "symlink">;

/** GitHub's commits, contents and trees API over the committed files. */
function githubHost(): Host {
  const commits = new Map<string, Record<string, string>>();
  let linked: Links = {};
  let tip = "";
  const sha = (text: string) => createHash("sha1").update(text).digest("hex");
  const base = `https://api.github.com/repos/${REPO}`;
  const at = (request: Request) =>
    commits.get(new URL(request.url).searchParams.get("ref") ?? "") ?? {};
  server.use(
    http.get(`${base}/commits/:ref`, () => HttpResponse.json({ sha: tip })),
    http.get(
      ({ request }) => new URL(request.url).pathname.includes("/contents"),
      ({ request }) => {
        const files = at(request);
        const path = decodeURIComponent(
          new URL(request.url).pathname.split("/contents/")[1] ?? "",
        );
        if (files[path] !== undefined) return HttpResponse.text(files[path]);
        const prefix = path ? `${path}/` : "";
        const names = new Map<string, "dir" | "file">();
        for (const file of Object.keys(files))
          if (file.startsWith(prefix)) {
            const [name, ...below] = file.slice(prefix.length).split("/");
            names.set(name as string, below.length > 0 ? "dir" : "file");
          }
        if (names.size === 0) return new HttpResponse(null, { status: 404 });
        const commit = new URL(request.url).searchParams.get("ref");
        return HttpResponse.json(
          [...names].map(([name, type]) => ({
            type,
            name,
            sha:
              type === "dir"
                ? sha(`${commit}:${prefix}${name}`)
                : sha(files[`${prefix}${name}`] as string),
          })),
        );
      },
    ),
    http.get(`${base}/git/trees/:sha`, ({ params }) => {
      for (const [commit, files] of commits) {
        const folders = new Set(
          Object.keys(files).flatMap((file) => {
            const parts = file.split("/");
            return parts
              .slice(1)
              .map((_, i) => parts.slice(0, i + 1).join("/"));
          }),
        );
        for (const folder of folders)
          if (sha(`${commit}:${folder}`) === params.sha)
            return HttpResponse.json({
              truncated: false,
              tree: Object.entries(files)
                .filter(([file]) => file.startsWith(`${folder}/`))
                .map(([file, text]) => ({
                  path: file.slice(folder.length + 1),
                  ...{
                    submodule: { type: "commit", mode: "160000" },
                    symlink: { type: "blob", mode: "120000" },
                    file: { type: "blob", mode: "100644" },
                  }[linked[file] ?? "file"],
                  sha: sha(text),
                  size: Buffer.byteLength(text),
                })),
            });
      }
      return new HttpResponse(null, { status: 404 });
    }),
  );
  return {
    source: { githubPatId: null, githubAppConfigId: null },
    commit(files, links = {}) {
      const placed = inFolder(files);
      linked = inFolder(links);
      tip = sha(JSON.stringify([commits.size, placed]));
      commits.set(tip, placed);
    },
    hide() {
      const missing = () => new HttpResponse(null, { status: 404 });
      server.use(
        http.get(`${base}/contents/${FOLDER}`, missing),
        http.get(`${base}/git/commits/:sha`, missing),
      );
    },
  };
}

async function gitlabHost(organizationId: string): Promise<Host> {
  const gitlab = new FakeGitlab(GITLAB, TOKEN);
  // A folder of many files spans pages.
  gitlab.treePageSize = 10;
  server.use(...gitlab.handlers());
  const token = await createGitlabToken({
    organizationId,
    data: { name: "Self-managed GitLab", gitlabUrl: GITLAB, token: TOKEN },
  });
  return {
    source: { gitlabTokenId: token.id },
    commit(files, links = {}) {
      const existing = gitlab.projects.get(REPO);
      const linked = (kind: Links[string]) =>
        new Set(
          Object.entries(inFolder(links)).flatMap(([path, is]) =>
            is === kind ? [path] : [],
          ),
        );
      if (!existing) {
        gitlab.addProject({ path: REPO, files: inFolder(files) });
        return;
      }
      existing.symlinks = linked("symlink");
      existing.submodules = linked("submodule");
      // The fake's own commit only adds: replace the tree to remove files.
      const sha = gitlab.commit(REPO, "main", {
        "moved.txt": String(existing.commits.size),
      });
      existing.commits.set(sha, new Map(Object.entries(inFolder(files))));
    },
    hide() {
      const project = `${GITLAB}/api/v4/projects/${encodeURIComponent(REPO)}`;
      const missing = () => new HttpResponse(null, { status: 404 });
      server.use(
        http.get(`${project}/repository/tree`, missing),
        // The branch still resolves; the commit it names is not shown.
        http.get(`${project}/repository/commits/:sha`, ({ params }) =>
          params.sha === "main" ? undefined : missing(),
        ),
      );
    },
  };
}

const inFolder = <T extends string>(files: Record<string, T>) =>
  Object.fromEntries(
    Object.entries(files).map(([path, text]) => [`${FOLDER}/${path}`, text]),
  );

describe.each(["github", "gitlab"] as const)(
  "batteries of the policy repository on %s",
  (provider) => {
    let app: FastifyInstanceWithZod;
    let organizationId: string;
    let userId: string;
    let host: Host;

    beforeEach(
      async ({
        makeOrganization,
        makeUser,
        makeMember,
        makeInternalMcpCatalog,
        makeTool,
      }) => {
        organizationId = (await makeOrganization()).id;
        const user = await makeUser();
        userId = user.id;
        await makeMember(user.id, organizationId, { role: ADMIN_ROLE_NAME });
        for (const name of ["notes", "memos", "team_notes"]) {
          const catalog = await makeInternalMcpCatalog({
            organizationId,
            name,
          });
          for (const tool of ["read_note", "list_notes"])
            await makeTool({
              catalogId: catalog.id,
              name: `${name}__${tool}`,
              rawName: tool,
            });
        }
        config.openappa.enabled = true;
        app = createFastifyInstance();
        app.addHook("onRequest", async (request) => {
          Object.assign(request, { user, organizationId });
        });
        registerRoutePermissions(app);
        await app.register(routes);
        host =
          provider === "github"
            ? githubHost()
            : await gitlabHost(organizationId);
      },
    );

    /** Push `files` with the policy, and pull them. */
    const push = async (
      files: Record<string, string>,
      policy = root,
      links: Links = {},
    ) => {
      host.commit({ "appa.toml": policy, ...files }, links);
      if (!(await OpenAppaGithubSyncModel.find(organizationId))) {
        const response = await app.inject({
          method: "PUT",
          url: "/api/openappa/github-sync",
          payload: {
            repo: REPO,
            ref: "main",
            path: `${FOLDER}/appa.toml`,
            interval: "1h",
            ...host.source,
          },
        });
        expect(response.statusCode, response.body).toBe(200);
      }
      await syncAppaGithubPolicy(organizationId);
      return (await OpenAppaGithubSyncModel.find(organizationId))
        ?.lastSyncError;
    };
    const served = async () =>
      (await openappaBatteriesService.servedComposition(organizationId)) ?? "";
    const queued = () =>
      db
        .select()
        .from(schema.tasksTable)
        .where(eq(schema.tasksTable.taskType, "openappa_policy_validation"));

    test("adding, changing, renaming and removing a folder is all it takes", async () => {
      expect(await push(battery("notes"))).toBeNull();
      expect(await served()).toContain("mcp/notes/read_note");
      expect(await served()).toContain('trust = "suspicious"');
      // The stored policy stays as written; the battery is in no upload list.
      expect(
        await GuardrailsPolicyModel.findLatest(organizationId),
      ).toMatchObject({ content: root, revision: 1 });
      expect(
        await OpenAppaBatteryPackageModel.listNewestPerName(organizationId),
      ).toEqual([]);
      const { batteries } =
        await openappaBatteriesService.policyDeclarations(organizationId);
      expect(batteries).toMatchObject([
        { name: "notes", source: "repository" },
      ]);
      const before = (await queued()).length;

      // The policy's text is the same: only the battery moved.
      expect(await push(battery("notes", "trusted"))).toBeNull();
      expect(await served()).toContain('trust = "trusted"');
      expect(await queued()).toHaveLength(before + 1);

      expect(await push(battery("memos"))).toBeNull();
      expect(await served()).toContain("mcp/memos/read_note");
      expect(await served()).not.toContain("mcp/notes/");

      expect(await push({})).toBeNull();
      expect(await served()).not.toContain("mcp/memos/");
    });

    test("a battery governs the servers it is attached to, whatever their names", async () => {
      const unattached = root.replace(ALIASES, "");
      const declared = async () =>
        (await openappaBatteriesService.policyDeclarations(organizationId))
          .batteries;
      const listed = async () =>
        (await openappaBatteriesService.listBatteries(organizationId)).find(
          ({ name }) => name === "notes",
        );
      const catalogOf = async (name: string) => {
        const [catalog] = await db
          .select()
          .from(schema.internalMcpCatalogTable)
          .where(
            and(
              eq(schema.internalMcpCatalogTable.organizationId, organizationId),
              eq(schema.internalMcpCatalogTable.name, name),
            ),
          );
        return catalog?.id as string;
      };
      const change = async (content: string, step: "attach" | "detach") =>
        openappaBatteriesService.serverChangeContent({
          organizationId,
          content,
          batteryName: "notes",
          catalogId: await catalogOf("team_notes"),
          change: step,
        });

      // A server of the battery's own name is only suggested, never attached.
      expect(await push(battery("notes"), unattached)).toBeNull();
      expect(await declared()).toEqual([]);
      expect(await listed()).toMatchObject({
        source: "repository",
        installs: [],
      });
      const notes = await catalogOf("notes");
      expect(
        (
          await openappaBatteriesService.batteriesForCatalogs({
            organizationId,
            catalogIds: [notes],
          })
        ).get(notes),
      ).toMatchObject({
        battery: "notes",
        status: "available",
        include: INCLUDE,
      });

      const attached = await change(unattached, "attach");
      expect(attached).toContain('notes = ["team_notes"]');
      expect(await push(battery("notes"), attached)).toBeNull();
      expect(await declared()).toMatchObject([
        {
          name: "notes",
          status: "active",
          servers: [{ target: "team_notes" }],
        },
      ]);

      // Detaching the last server keeps the entry every folder shares.
      const detached = await change(attached, "detach");
      expect(detached).toContain(INCLUDE);
      expect(detached).not.toContain("team_notes");
      expect(await push(battery("notes"), detached)).toBeNull();
      expect(await declared()).toEqual([]);
    });

    test("while Git sync is off, the page attaches and detaches a battery itself", async () => {
      expect(await push(battery("notes"))).toBeNull();
      await db
        .update(schema.openappaGithubSyncTable)
        .set({ interval: null })
        .where(
          eq(schema.openappaGithubSyncTable.organizationId, organizationId),
        );
      const saved = async () =>
        (await GuardrailsPolicyModel.findLatest(organizationId))?.content;
      const [catalog] = await db
        .select()
        .from(schema.internalMcpCatalogTable)
        .where(eq(schema.internalMcpCatalogTable.name, "team_notes"));

      const { installId } = await openappaBatteriesService.createInstall({
        userId,
        organizationId,
        install: {
          batteryName: "notes",
          catalogId: catalog?.id,
          packageHash: null,
        },
      });
      expect(await saved()).toMatch(/notes = \["notes", "team_notes"\]/);
      expect(await saved()).toContain(`include = ["${INCLUDE}"]`);

      await openappaBatteriesService.deleteInstall({
        userId,
        organizationId,
        id: installId as string,
      });
      expect(await saved()).toContain('notes = ["notes"]');
      expect(await saved()).toContain(`include = ["${INCLUDE}"]`);
    });

    test("a refused folder names itself and the last accepted policy stays", async () => {
      expect(await push(battery("notes"))).toBeNull();
      const kept = await served();
      const error = await push({
        ...battery("notes", "trusted"),
        "batteries/memos/appa-package.toml": manifest("memos"),
        // Rules for a server the battery is not for.
        "batteries/memos/appa.toml": rules("payments", "trusted"),
      });
      expect(error).toContain("batteries/memos: ");
      expect(error).not.toContain("batteries/notes: ");
      expect(await served()).toBe(kept);
    });

    test("what a folder cannot hold is refused by name, and files that are no battery's are left out", async () => {
      expect(
        await push({
          ...battery("notes"),
          "batteries/README.md": "How to add one.",
          "batteries/notes/__pycache__/label.pyc": "compiled",
          "batteries/notes/.DS_Store": "finder",
          "batteries/drafts/todo.md": "Not a battery.",
        }),
      ).toBeNull();
      expect(await served()).toContain("mcp/notes/read_note");
      const many = Object.fromEntries(
        Array.from({ length: 65 }, (_, index) => [
          `batteries/notes/extra-${index}.md`,
          "",
        ]),
      );
      expect(await push({ ...battery("notes"), ...many })).toContain(
        "batteries/notes holds 67 files; a battery has at most 64",
      );
    });

    test("a submodule or a link in a battery's place is refused by name, not left out", async () => {
      expect(await push(battery("notes"))).toBeNull();
      const kept = await served();
      for (const [path, kind, name] of [
        ["batteries/memos", "submodule", "a Git submodule"],
        ["batteries/memos", "symlink", "a symbolic link"],
        ["batteries/memos/appa.toml", "symlink", "a symbolic link"],
        ["batteries/notes/shared", "submodule", "a Git submodule"],
      ] as const)
        expect(
          await push({ ...battery("notes", "trusted"), [path]: "" }, root, {
            [path]: kind,
          }),
        ).toContain(`${path} is ${name}`);
      // Nor is the whole folder taken for one that is not there.
      for (const kind of ["submodule", "symlink"] as const)
        expect(
          await push({ batteries: "" }, root, { batteries: kind }),
        ).toContain(
          "batteries is a Git submodule, a symbolic link or a file, and only a folder is read",
        );
      expect(await served()).toBe(kept);

      // Links where no battery belongs stay out, as files there do.
      const elsewhere = [
        "batteries/README.md",
        "batteries/.github",
        "batteries/drafts/todo.md",
      ];
      expect(
        await push(
          {
            ...battery("notes", "trusted"),
            ...Object.fromEntries(elsewhere.map((path) => [path, ""])),
          },
          root,
          Object.fromEntries(elsewhere.map((path) => [path, "symlink"])),
        ),
      ).toBeNull();
      expect(await served()).not.toBe(kept);
    });

    test("batteries that are too large together or hold no text are refused by name", async () => {
      // The same bytes at every path: each copy counts.
      const large = Object.fromEntries(
        Array.from({ length: 9 }, (_, index) => [
          `batteries/notes/data-${index}.txt`,
          "x".repeat(1024 * 1024),
        ]),
      );
      expect(await push({ ...battery("notes"), ...large })).toContain(
        "The batteries in batteries/ hold more than 8 MiB together",
      );
      expect(
        await push({
          ...battery("notes"),
          "batteries/notes/label.py": "print('\u0000')\n",
        }),
      ).toContain("batteries/notes/label.py holds a NUL character");
    });

    test("a policy that uses what a battery declares only once its key is bound is refused with the reason", async () => {
      vi.spyOn(sandboxRuntimeService, "isEnabled", "get").mockReturnValue(true);
      const variant = `[policy]\nversion = 2\n\n[externals.audience.notes]\ncommand = ["python3", "readers.py"]\ntoken_env = "${NOTES_KEY}"\nlookup = "people"\nselectors = [{ template = "note/<id>/readers" }]\n`;
      const files = {
        ...battery("notes"),
        "batteries/notes/appa-package.toml": `${manifest("notes", 'helpers = ["readers.py"]\n')}
[battery.targets.single-user]
policy = "single-user.toml"

[battery.targets.multi-user]
policy = "multi-user.toml"
`,
        "batteries/notes/single-user.toml": variant,
        "batteries/notes/multi-user.toml": variant,
        "batteries/notes/readers.py": "print('{}')\n",
      };
      expect(await push(files)).toBeNull();
      const error = await push(
        files,
        `${root}\n[externals.audience.people]\nreaders = { "notes:17" = "ana@example.com" }\n`,
      );
      expect(error).toContain('"people" is a readers table');
      expect(error).toContain(`The notes battery waits for ${NOTES_KEY}`);
    });

    test("a changed script keeps the credential its battery already reads, and runs from the stored files", async () => {
      expect(await push(scripted("print('one')\n"))).toBeNull();
      await OpenAppaCredentialBindingModel.upsert({
        organizationId,
        variable: NOTES_KEY,
        credentialKey: "notes-key",
        updatedBy: userId,
      });
      expect(await push(scripted("print('two')\n"))).toBeNull();
      const stored = await db
        .select()
        .from(schema.openappaBatteryPackagesTable)
        .where(
          and(
            eq(
              schema.openappaBatteryPackagesTable.organizationId,
              organizationId,
            ),
            eq(schema.openappaBatteryPackagesTable.fromRepository, true),
          ),
        );
      expect(
        stored
          .map((row) => row.files.find(({ path }) => path === "label.py")?.text)
          .sort(),
      ).toEqual(["print('one')\n", "print('two')\n"]);
    });

    test("a repository that is out of reach is not read as one without batteries", async () => {
      expect(await push(battery("notes"))).toBeNull();
      const kept = await served();
      host.hide();
      expect(await push(battery("notes", "trusted"))).toContain(
        "Check repository access",
      );
      expect(await served()).toBe(kept);
    });

    test("a host that stops answering changes nothing that is served", async () => {
      expect(await push(battery("notes"))).toBeNull();
      const kept = await served();
      const outage = vi
        .spyOn(openappaRepositoryIncludes, "readBatteries")
        .mockRejectedValue(new ApiError(502, "The host does not answer"));
      try {
        await openappaBatteriesService.recompile(organizationId);
        expect(await served()).toBe(kept);
      } finally {
        outage.mockRestore();
      }
    });

    test("a battery whose rules reach another server's tools through a selector is refused", async () => {
      const error = await push({
        "batteries/notes/appa-package.toml": manifest("notes"),
        "batteries/notes/appa.toml": rules("notes", "trusted").replace(
          'name = "mcp/notes/read_note"',
          'name = "*"',
        ),
      });
      expect(error).toContain("batteries/notes: ");
      expect(await GuardrailsPolicyModel.findLatest(organizationId)).toBeNull();
    });

    test("a policy without the include reads no folder", async () => {
      const plain = root.replace(`include = ["${INCLUDE}"]\n\n`, "");
      expect(await push(battery("notes"), plain)).toBeNull();
      expect(await served()).not.toContain("mcp/notes/");
    });
  },
);
