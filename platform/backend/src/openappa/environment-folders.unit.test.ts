import { describe, expect, test } from "vitest";
import {
  environmentManifestText,
  environmentPathOf,
  environmentPolicyPath,
  placedEnvironmentFolders,
  resolveEnvironmentFolders,
} from "./environment-folders";

const ORGANIZATION = "f1bd1c64-6f53-4c4a-9e0b-2b7b6f1d3c10";
const LAUNCH = "1a2efd78-e515-4d1a-a896-63031775fdb0";
const EXPLORE = "49270199-e957-48f1-ae29-9d72e9685870";

const manifest = (id: string, extra = "") =>
  `schema = 1\nid = "${id}"\nname = "Launch"\norganization = "${ORGANIZATION}"\n${extra}`;

describe("an environment's manifest", () => {
  test("names the environment by its id, lower-cased", () => {
    expect([
      ...readManifest(manifest(LAUNCH.toUpperCase())).folders.keys(),
    ]).toEqual([LAUNCH]);
  });

  test("refuses the id default: the built-in environment's files are the policy's own folder", () => {
    for (const id of ["default", "Default"])
      expect(readManifest(`schema = 1\nid = "${id}"\n`)).toEqual({
        folders: new Map(),
        errors: [
          `environments/launch/environment.toml: id = "${id}" names the built-in environment, which has no folder under environments/: its files are the policy's own folder. Move this folder's files there, or set id to another environment's id.`,
        ],
        skipped: [],
      });
  });

  test("a [deleted] table marks the environment deleted, its time written either way", () => {
    for (const deleted of [
      '[deleted]\nat = 2026-11-30T09:15:00Z\nby = "admin@example.com"\n',
      '[deleted]\nat = "2026-11-30T09:15:00Z"\n',
    ])
      expect(readManifest(manifest(LAUNCH, deleted))).toEqual({
        folders: new Map(),
        errors: [],
        skipped: [
          "environments/launch: the environment is marked deleted, so its policy is not read.",
        ],
      });
  });

  test("keys a later version adds are left alone", () => {
    const { folders, errors } = readManifest(
      manifest(LAUNCH, 'owner = "platform"\n'),
    );
    expect(errors).toEqual([]);
    expect([...folders.keys()]).toEqual([LAUNCH]);
  });

  test("refuses a manifest that does not parse, lacks its schema or id, or states a schema this version does not read", () => {
    const errorsOf = (text: string) => readManifest(text).errors;
    expect(errorsOf("schema = \n")).toEqual([
      expect.stringMatching(
        /^environments\/launch\/environment\.toml: not valid TOML/,
      ),
    ]);
    expect(errorsOf(`id = "${LAUNCH}"\n`)).toEqual([
      "environments/launch/environment.toml: start the file with schema = 1.",
    ]);
    expect(errorsOf(`schema = 2\nid = "${LAUNCH}"\n`)).toEqual([
      "environments/launch/environment.toml: schema = 2 is not one this version of Archestra reads: write schema = 1.",
    ]);
    expect(errorsOf('schema = "1"\nid = ""\n')).toEqual([
      'environments/launch/environment.toml: schema = "1" is not one this version of Archestra reads: write schema = 1.',
      "environments/launch/environment.toml: set id to the environment's id.",
    ]);
    expect(errorsOf(`schema = 1\nid = "${LAUNCH}"\ndeleted = true\n`)).toEqual([
      "environments/launch/environment.toml: write [deleted] as a table, with at and by.",
    ]);
  });
});

describe("resolveEnvironmentFolders", () => {
  const live = new Set([LAUNCH, EXPLORE]);

  test("finds each environment's folder by its manifest, whatever the folder is named; a folder without a level reads as an empty one", () => {
    const { folders, errors, skipped } = resolveEnvironmentFolders({
      organizationId: ORGANIZATION,
      live,
      listings: [
        // Renamed in Archestra since: the folder keeps its old name.
        {
          folder: "environments/staging",
          manifest: manifest(LAUNCH),
          policy:
            '[[policy.tool]]\nname = "github__create_issue"\ndelta = {}\n',
        },
        {
          folder: "environments/explore",
          manifest: manifest(EXPLORE),
          policy: null,
        },
      ],
    });
    expect(errors).toEqual([]);
    expect(skipped).toEqual([]);
    expect([...folders.keys()].sort()).toEqual([LAUNCH, EXPLORE].sort());
    expect(folders.get(LAUNCH)?.folder).toBe("environments/staging");
    expect(folders.get(EXPLORE)?.policy).toBeNull();
  });

  test("leaves out, and names, a folder marked deleted, one for an environment the organization does not have, and one for another organization", () => {
    const { folders, errors, skipped } = resolveEnvironmentFolders({
      organizationId: ORGANIZATION,
      live,
      listings: [
        {
          folder: "environments/launch",
          manifest: manifest(
            LAUNCH,
            '[deleted]\nat = "2026-11-30T09:15:00Z"\nby = "admin@example.com"\n',
          ),
          policy: "",
        },
        {
          folder: "environments/gone",
          manifest: manifest("8b1f6b70-0f39-4c55-a7c1-2f0a1c2b9e11"),
          policy: "",
        },
        {
          folder: "environments/elsewhere",
          manifest: `schema = 1\nid = "${EXPLORE}"\norganization = "another"\n`,
          policy: "",
        },
      ],
    });
    expect(errors).toEqual([]);
    expect(folders.size).toBe(0);
    expect(skipped).toEqual([
      "environments/launch: the environment is marked deleted, so its policy is not read.",
      'environments/gone: no environment here has the id "8b1f6b70-0f39-4c55-a7c1-2f0a1c2b9e11", so its policy is not read.',
      "environments/elsewhere: the folder is for another organization, so its policy is not read.",
    ]);
  });

  test("without the live environments every manifest's environment counts, and a manifest that names no organization is this one's", () => {
    const { folders } = resolveEnvironmentFolders({
      organizationId: ORGANIZATION,
      listings: [
        {
          folder: "environments/launch",
          manifest: `schema = 1\nid = "${LAUNCH}"\n`,
          policy: "",
        },
      ],
    });
    expect([...folders.keys()]).toEqual([LAUNCH]);
  });

  test("refuses two folders for one environment, a folder with no manifest, and a manifest that cannot be read", () => {
    const { folders, errors } = resolveEnvironmentFolders({
      organizationId: ORGANIZATION,
      live,
      listings: [
        {
          folder: "environments/launch",
          manifest: manifest(LAUNCH),
          policy: "",
        },
        // Marked deleted, and still a second folder for Launch.
        {
          folder: "environments/launch-old",
          manifest: manifest(
            LAUNCH,
            '[deleted]\nat = "2026-11-30T09:15:00Z"\n',
          ),
          policy: "",
        },
        { folder: "environments/explore", manifest: null, policy: "" },
        {
          folder: "environments/broken",
          manifest: `id = "${EXPLORE}"\n`,
          policy: null,
        },
      ],
    });
    expect(folders.size).toBe(0);
    expect(errors).toEqual([
      "environments/broken/environment.toml: start the file with schema = 1.",
      "environments/explore holds files but no environment.toml, so they are no environment's. If the environment's folder was renamed, move these files into the environment's folder; a new environment's folder starts with an environment.toml that holds schema = 1 and the environment's id.",
      `environments/launch and environments/launch-old are each for the environment "${LAUNCH}": keep one folder for it.`,
    ]);
  });
});

describe("a folder with files and no manifest", () => {
  test("is refused, naming the folder the environment's files go to now when the manifest it held before names one", () => {
    const listings = [
      {
        folder: "environments/pre-prod",
        manifest: manifest(LAUNCH),
        policy: "",
      },
      // Written by a pull request opened before the folder was renamed.
      { folder: "environments/staging", manifest: null, policy: null },
      { folder: "environments/notes", manifest: null, policy: "" },
    ];
    const { folders, errors } = resolveEnvironmentFolders({
      organizationId: ORGANIZATION,
      listings,
      formerManifests: new Map([
        ["environments/staging", manifest(LAUNCH)],
        // An environment that has no folder now: where its files go is not known.
        ["environments/notes", manifest(EXPLORE)],
      ]),
    });
    expect(folders.size).toBe(1);
    expect(errors).toEqual([
      "environments/staging holds files but no environment.toml: the environment's folder was renamed to environments/pre-prod. Move these files into environments/pre-prod.",
      expect.stringMatching(
        /^environments\/notes holds files but no environment\.toml, so they are no environment's\. If the environment's folder was renamed, move these files into the environment's folder;/,
      ),
    ]);
  });
});

describe("environmentManifestText", () => {
  test("writes the same bytes for the same environment, which read back as that environment's manifest", () => {
    const text = environmentManifestText({
      key: LAUNCH.toUpperCase(),
      name: 'Launch "EU"',
      organizationId: ORGANIZATION,
    });
    expect(text).toBe(
      environmentManifestText({
        key: LAUNCH,
        name: 'Launch "EU"',
        organizationId: ORGANIZATION,
      }),
    );
    const { folders, errors } = readManifest(text);
    expect(errors).toEqual([]);
    expect([...folders.keys()]).toEqual([LAUNCH]);
  });

  test("marks a deleted environment with when and by whom, and the folder is then left out", () => {
    const text = environmentManifestText({
      key: LAUNCH,
      name: "Launch",
      organizationId: ORGANIZATION,
      deleted: { at: "2026-12-01T09:00:00.123Z", by: "admin@example.com" },
    });
    expect(text).toContain(
      '[deleted]\nat = 2026-12-01T09:00:00Z\nby = "admin@example.com"\n',
    );
    expect(readManifest(text).skipped).toEqual([
      "environments/launch: the environment is marked deleted, so its policy is not read.",
    ]);
  });
});

describe("placedEnvironmentFolders", () => {
  const SRE = "d36a4c1e-2f55-4e9e-9a1b-55f0c0aa0d17";
  const listing = (folder: string, id: string | null, extra = "") => ({
    folder,
    manifest: id ? manifest(id, extra) : null,
    policy: null,
  });

  test("keeps a folder named for its environment, moves a renamed one, and gives a new one its name, a free suffix when the name is taken", () => {
    const placed = placedEnvironmentFolders({
      organizationId: ORGANIZATION,
      listings: [
        // Launch was renamed Production in Archestra.
        listing("environments/launch", LAUNCH),
        // Explore keeps a suffixed folder: its name was taken when it was made.
        listing("environments/explore-2", EXPLORE),
        // A folder no environment's manifest names still takes its name.
        listing("environments/explore", null),
        listing(
          "environments/production",
          "9e5d4f62-1c0b-4b7e-8f53-0d6c7a1b2c3d",
          '[deleted]\nat = "2026-11-30T09:15:00Z"\n',
        ),
      ],
      wanted: [
        { key: LAUNCH, name: "Production" },
        { key: EXPLORE, name: "Explore" },
        { key: SRE, name: "Explore" },
      ],
    });
    expect(Object.fromEntries(placed)).toEqual({
      [LAUNCH]: {
        folder: "environments/production-2",
        from: "environments/launch",
      },
      [EXPLORE]: {
        folder: "environments/explore-2",
        from: "environments/explore-2",
      },
      [SRE]: { folder: "environments/explore-3", from: null },
    });
  });

  test("finds an environment's folder by its manifest also when the manifest marks it deleted, as for an environment restored with its id", () => {
    const placed = placedEnvironmentFolders({
      organizationId: ORGANIZATION,
      listings: [
        listing(
          "environments/sre",
          SRE,
          '[deleted]\nat = "2026-11-30T09:15:00Z"\n',
        ),
      ],
      wanted: [{ key: SRE, name: "SRE" }],
    });
    expect(placed.get(SRE)).toEqual({
      folder: "environments/sre",
      from: "environments/sre",
    });
  });
});

test("environmentPathOf tells an environment folder's manifest, level, server files and other files apart", () => {
  expect(
    environmentPathOf("environments/launch/environment.toml", "mcp"),
  ).toEqual({ folder: "environments/launch", file: "manifest" });
  expect(environmentPathOf("environments/launch/appa.toml", "mcp")).toEqual({
    folder: "environments/launch",
    file: "level",
  });
  expect(
    environmentPathOf(
      "environments/launch/servers/payments_api.toml",
      "servers",
    ),
  ).toEqual({
    folder: "environments/launch",
    file: "server",
    namespace: "payments_api",
  });
  for (const path of [
    "environments/launch/mcp/drafts/payments_api.toml",
    "environments/launch/notes.toml",
  ])
    expect(environmentPathOf(path, "mcp")).toEqual({
      folder: "environments/launch",
      file: "other",
    });
  for (const path of [
    "environments/README.md",
    "mcp/payments_api.toml",
    "appa.toml",
  ])
    expect(environmentPathOf(path, "mcp")).toBeNull();
});

test("environmentPolicyPath names an environment's folder after its name", () => {
  expect(environmentPolicyPath("Launch (EU) ")).toBe(
    "environments/launch-eu/appa.toml",
  );
  expect(environmentPolicyPath("···")).toBe(
    "environments/environment/appa.toml",
  );
});

// ===

/** What one folder, `environments/launch`, holding `text` as its manifest reads as. */
function readManifest(text: string) {
  return resolveEnvironmentFolders({
    organizationId: ORGANIZATION,
    listings: [{ folder: "environments/launch", manifest: text, policy: "" }],
  });
}
