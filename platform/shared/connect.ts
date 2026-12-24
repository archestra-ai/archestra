import { z } from "zod";
import {
  INSTALLER_CLIENT_IDS,
  type InstallerClientId,
} from "./connection-setup";

/**
 * Shapes and constants of `archestra connect` and `archestra disconnect`: the
 * plan a redeemed ticket returns, its steps, the manifest that tells the
 * program which apps this deployment sets up, and the context file that a
 * download of the program brings with it.
 *
 * The `archestra` program mirrors these shapes as serde types in
 * `desktop/src/connect/`. Every stored or sent shape carries
 * `format: CONNECT_FORMAT`; a program that meets a higher format changes
 * nothing and asks for an update.
 */

export const CONNECT_FORMAT = 1;

// ===================================================================
// Paths
// ===================================================================

/**
 * Folders a plan names a path by; the program resolves each on the computer.
 * - `home`: the user's home folder.
 * - `archestraDir`: `{home}/.archestra`.
 * - `claudeConfigDir`: `CLAUDE_CONFIG_DIR` when set and not empty, else
 *   `{home}/.claude`.
 * - `claudeConfigHome`: the folder of `.claude.json`: `CLAUDE_CONFIG_DIR` when
 *   set and not empty, else `{home}`.
 * - `codexHome`: Codex's folder: `CODEX_HOME` when set and not empty, else
 *   `{home}/.codex`.
 * - `claudeDesktopDir`: Claude Desktop's folder of third-party configuration
 *   (`Claude-3p`): in `{home}/Library/Application Support` on macOS, in
 *   `LOCALAPPDATA` on Windows, in `XDG_CONFIG_HOME` (else `{home}/.config`)
 *   on Linux. Program 0.5.13 and later.
 * - `claudeDesktopStandardDir`: the folder Claude Desktop reads while it is
 *   signed in to Claude.ai (`Claude`): where `claudeDesktopDir` is, except on
 *   Windows, where it is in `APPDATA`. Program 0.5.13 and later.
 */
export const CONNECT_PATH_BASES = [
  "home",
  "archestraDir",
  "claudeConfigDir",
  "claudeConfigHome",
  "codexHome",
  "claudeDesktopDir",
  "claudeDesktopStandardDir",
] as const;

/**
 * A path below one of {@link CONNECT_PATH_BASES}. `rel` is `/`-separated, not
 * absolute, and has no empty, `.` or `..` segment. It is empty only when the
 * base folder itself is the target.
 */
export const ConnectPathRefSchema = z.strictObject({
  base: z.enum(CONNECT_PATH_BASES),
  rel: z
    .string()
    .max(1024)
    .refine(isPlainRelativePath, "must be a plain relative path"),
});

export type ConnectPathRef = z.infer<typeof ConnectPathRefSchema>;

// ===================================================================
// Steps
// ===================================================================

/** The part of an app's setup a step belongs to; absent: the app as a whole. */
export const ConnectPartSchema = z.enum([
  "tools",
  "proxy",
  "skills",
  "plugins",
  "launch",
]);

const KeyPathSchema = z.array(z.string()).min(1).max(32);

/** A key, or every key of the object at that depth. */
const KeySegmentSchema = z.union([
  z.string(),
  z.strictObject({ anyKey: z.literal(true) }),
]);

const JsonRemoveFields = {
  file: ConnectPathRefSchema,
  at: z.array(KeySegmentSchema).min(1).max(32),
  /** Remove only a string value that starts with one of these. */
  when: z
    .strictObject({ stringStartsWith: z.array(z.string().min(1)).optional() })
    .optional(),
};

const StepBase = {
  /** Unique in the plan, stable across revisions for the same target. */
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/),
  /** One line the terminal prints before the step. */
  say: z.string().optional(),
  part: ConnectPartSchema.optional(),
  /**
   * The step is of the plan only while these parts are on on the computer
   * (the person can turn a part off there): what an app takes only together
   * with another part. Program 0.5.13 and later.
   */
  ifOn: z.array(ConnectPartSchema).optional(),
  /**
   * The step is of the plan only while these parts are off on the computer:
   * what stands in for a step of `ifOn`. Program 0.5.13 and later.
   */
  ifOff: z.array(ConnectPartSchema).optional(),
};

export const ConnectStepSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...StepBase,
    type: z.literal("fileWrite"),
    path: ConnectPathRefSchema,
    content: z.string(),
    mode: z.enum(["private", "readable", "executable"]).optional(),
  }),
  z.strictObject({
    ...StepBase,
    type: z.literal("jsonSet"),
    file: ConnectPathRefSchema,
    at: KeyPathSchema,
    /**
     * Any JSON value. Not `z.json()`: its recursive schema has no form in the
     * OpenAPI document the API client is generated from.
     */
    value: z.unknown().refine((value) => value !== undefined, "is required"),
    ifAbsent: z.boolean().optional(),
  }),
  z.strictObject({
    ...StepBase,
    /**
     * Sets the value at `at` to a command line that runs this program with
     * `args`: the program's own path, quoted for the system shell (`/bin/sh`,
     * or `cmd` on Windows), then each argument quoted. An app runs it to get a
     * short-lived credential. Undone like `jsonSet`. Only a program that
     * holds a CLI grant gets this step.
     *
     * With `within`, the value at `at` is the object `within.value` with the
     * command line at its key `within.key`: one step writes the whole entry,
     * because two steps cannot change one place.
     */
    type: z.literal("jsonSetProgramCommand"),
    file: ConnectPathRefSchema,
    at: KeyPathSchema,
    args: z.array(z.string().min(1)).min(1),
    within: z
      .strictObject({
        value: z.record(z.string(), z.unknown()),
        key: z.string().min(1),
      })
      .optional(),
  }),
  z.strictObject({
    ...StepBase,
    type: z.literal("jsonRemove"),
    ...JsonRemoveFields,
    /** The removed value was an earlier setup's own: disconnect leaves it out. */
    owned: z.boolean().optional(),
  }),
  z.strictObject({
    ...StepBase,
    type: z.literal("jsonListAdd"),
    file: ConnectPathRefSchema,
    at: KeyPathSchema,
    values: z.array(z.string()),
  }),
  z.strictObject({
    ...StepBase,
    type: z.literal("jsonStringLines"),
    file: ConnectPathRefSchema,
    at: KeyPathSchema,
    dropNames: z.array(z.string()),
    lines: z.array(z.string()),
  }),
  z.strictObject({
    ...StepBase,
    type: z.literal("command"),
    /** `argv[0]` is the app's own command, or `git` when the plan needs git. */
    argv: z.array(z.string().min(1)).min(1),
    /** Substrings replaced in everything the program prints. */
    redact: z.array(z.string().min(1)).optional(),
    /** A non-zero exit prints this and the plan goes on. */
    onFailure: z.strictObject({ warn: z.string() }).optional(),
    /** Required: every change a plan makes can be undone. */
    undo: z.strictObject({
      argv: z.array(z.string().min(1)).min(1).optional(),
      cleanup: z
        .array(
          z.strictObject({
            type: z.literal("jsonRemove"),
            ...JsonRemoveFields,
          }),
        )
        .optional(),
    }),
    /**
     * A key that exists exactly when the command's result is in place: of a
     * TOML file when the file name ends in `.toml`, of a JSON file otherwise.
     * The same goes for a `cleanup` entry.
     */
    present: z
      .strictObject({ file: ConnectPathRefSchema, at: KeyPathSchema })
      .optional(),
  }),
  z.strictObject({
    ...StepBase,
    type: z.literal("profileBlock"),
    block: z.string().regex(/^[a-z0-9-]{1,64}$/),
    shells: z.strictObject({
      bash: z.string().optional(),
      zsh: z.string().optional(),
      powershell: z.string().optional(),
    }),
  }),
  z.strictObject({
    ...StepBase,
    type: z.literal("claudeCodeMarketplace"),
    name: z.string().min(1),
    /** Carries a credential: redacted in output and never stored. */
    cloneUrl: z.string().min(1),
    autoUpdate: z.boolean(),
  }),
  z.strictObject({
    ...StepBase,
    type: z.literal("tomlSet"),
    file: ConnectPathRefSchema,
    /** Table names, then the key. */
    at: KeyPathSchema,
    /**
     * Any JSON value but null: an object becomes a table, its nested objects
     * sub-tables. Not `z.json()`, as for `jsonSet`.
     */
    value: z
      .unknown()
      .refine(
        (value) => value !== undefined && value !== null,
        "is required and not null",
      ),
    ifAbsent: z.boolean().optional(),
    /**
     * Key paths inside the value that the app writes itself as well, such
     * as Codex's approval of each tool of an MCP server (`["tools"]`). What
     * is there is the app's, not the person's: a connect keeps it, and a
     * disconnect takes it away with the value. Program 0.3.0 and later.
     */
    appKeys: z.array(KeyPathSchema).max(8).optional(),
  }),
  z.strictObject({
    ...StepBase,
    type: z.literal("tomlRemove"),
    ...JsonRemoveFields,
    /** The removed value was an earlier setup's own: disconnect leaves it out. */
    owned: z.boolean().optional(),
  }),
  z.strictObject({
    ...StepBase,
    type: z.literal("codexMarketplace"),
    name: z.string().min(1),
    /** Carries a credential: redacted in output and never stored. */
    cloneUrl: z.string().min(1),
  }),
  z.strictObject({
    ...StepBase,
    /**
     * Lists Claude Desktop's profile `profileId` in `configLibrary/_meta.json` of
     * `claudeDesktopDir` and applies it. The plan fills the profile
     * (`configLibrary/<profileId>.json`) key by key. The program closes Claude
     * Desktop before the first change of the run and opens it again after.
     * Program 0.5.13 and later.
     */
    type: z.literal("claudeDesktopProfile"),
    profileId: z.uuid(),
    name: z.string().min(1).max(200),
  }),
  z.strictObject({
    ...StepBase,
    /**
     * The credential of Claude Desktop's LLM proxy. The program checks it
     * with one request to `url` (with `headers` and `model`), keeps it in the
     * credential store of the system, and names itself as the profile's
     * credential helper (`inferenceCredentialHelper`,
     * `inferenceCredentialHelperArgs`, `inferenceCredentialHelperTtlSec`:
     * the plan sets none of the three). With no `key` it is the person's
     * Claude subscription, which the program signs the person in to with the
     * browser when it has none the proxy takes. No credential is written to
     * a file. Program 0.5.13 and later.
     */
    type: z.literal("claudeDesktopCredential"),
    file: ConnectPathRefSchema,
    deployment: z.string().min(1),
    url: z.string().min(1),
    headers: z.record(z.string(), z.string()).optional(),
    model: z.string().min(1),
    /** A key of Archestra: redacted in output and never stored in a file. */
    key: z.string().min(1).optional(),
  }),
  z.strictObject({
    ...StepBase,
    /**
     * The MCP gateway as a connector of Claude Desktop that needs no sign-in
     * of its own, at `at` of `file` (`managedMcpServers`). The program names
     * itself as the connector's headers helper: Desktop runs `archestra
     * token --for mcp`, which prints the gateway's header with a token of the
     * program's sign-in to `deployment`. Only a setup of a signed-in program
     * (a CLI grant) gets this step. Program 0.5.13 and later.
     */
    type: z.literal("claudeDesktopGateway"),
    file: ConnectPathRefSchema,
    at: KeyPathSchema,
    name: z.string().min(1),
    url: z.string().min(1),
    deployment: z.string().min(1),
  }),
  z.strictObject({
    ...StepBase,
    /**
     * The MCP gateway as a local MCP server of a Claude Desktop that is
     * signed in to Claude.ai, where it reads no connector from the setup's
     * profile: at `at` of `file` (`mcpServers`, then the server's name, in
     * Desktop's own `claude_desktop_config.json`). The program names itself
     * as the server: Desktop runs `archestra mcp-gateway`, which passes each
     * message to the gateway at `url` with a token of the program's sign-in
     * to `deployment`. Only a setup of a signed-in program (a CLI grant) gets
     * this step. Program 0.5.13 and later.
     */
    type: z.literal("claudeDesktopLocalGateway"),
    file: ConnectPathRefSchema,
    at: KeyPathSchema,
    url: z.string().min(1),
    deployment: z.string().min(1),
  }),
  z.strictObject({
    ...StepBase,
    /**
     * Allows the marketplace at `cloneUrl` in Claude Desktop's profile, at
     * `at` of `file`, pinned to the commit of its `HEAD` so that Desktop
     * installs it by itself (over HTTPS). Program 0.5.13 and later.
     */
    type: z.literal("claudeDesktopMarketplace"),
    file: ConnectPathRefSchema,
    at: KeyPathSchema,
    name: z.string().min(1),
    /** A snapshot link: redacted in output. */
    cloneUrl: z.string().min(1),
  }),
  z.strictObject({
    ...StepBase,
    /**
     * The MCP gateway as a local MCP server of an app that starts its
     * servers itself: at `at` of `file`, the entry `{ command, args }`. The
     * program names itself as the server: the app runs `archestra
     * mcp-gateway`, which passes each message to the gateway at `url` with a
     * token of the program's sign-in to `deployment`. No token is in the
     * file. Only a setup of a signed-in program (a CLI grant) gets this step.
     * Undone like `jsonSet`. Program 0.5.15 and later.
     */
    type: z.literal("localGateway"),
    file: ConnectPathRefSchema,
    at: KeyPathSchema,
    url: z.string().min(1),
    deployment: z.string().min(1),
  }),
  z.strictObject({
    ...StepBase,
    /**
     * The plugin `name` of a marketplace as a plugin of Antigravity in the
     * folder `folder`: its skills, or with `whole` all its files. Antigravity
     * has no command that adds a private marketplace, so the program fetches
     * the marketplace at `cloneUrl` with git (once for all these steps of a
     * plan), copies the files into the folder, and brings them up to date
     * once a day. It keeps the address in the credential store of the system,
     * in no file. With `onFailure`, the setup goes on without a plugin that
     * cannot be added, and its part shows the text. Undone: the files that
     * the program put there go. Program 0.5.15 and later.
     */
    type: z.literal("antigravityPlugin"),
    folder: ConnectPathRefSchema,
    name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    /** Carries a credential: redacted in output, never in a file. */
    cloneUrl: z.string().min(1),
    whole: z.boolean().optional(),
    onFailure: z.strictObject({ warn: z.string() }).optional(),
  }),
  z.strictObject({
    ...StepBase,
    /**
     * Writes Codex's model catalog to `path`, with direct tool calls for
     * every model: the program takes the catalog that Codex last downloaded
     * (`models_cache.json` in its folder), else the one the app's own
     * command came with (`codex debug models --bundled`), sets each model's
     * `tool_mode` to `"direct"` and `supports_search_tool` to false, and
     * keeps the file private. An app that reads `model_catalog_json` from
     * `config.toml` then calls each MCP tool itself, so the LLM proxy sees
     * every call. The step comes before the step that sets the key: Codex
     * does not start with a catalog that is missing. Undone like
     * `fileWrite`. Program 0.5.13 and later.
     */
    type: z.literal("codexModelCatalog"),
    path: ConnectPathRefSchema,
  }),
  z.strictObject({
    ...StepBase,
    type: z.literal("note"),
    level: z.enum(["ok", "warn", "info"]),
    text: z.string(),
    /**
     * The note's part is not in place until the person does what the note
     * says: the program shows the part as needing a step, with this text.
     * Program 0.5.13 and later.
     */
    byHand: z.boolean().optional(),
  }),
]);

export type ConnectStep = z.infer<typeof ConnectStepSchema>;

// ===================================================================
// Plan
// ===================================================================

/**
 * How the program asks the app whether it is signed in to the gateway: it
 * runs `argv` and reads the first line of the output that starts with
 * `prefix`. A text of `signedOut` there means not signed in, else one of
 * `signedIn` means signed in; anything else says nothing. Optional: a
 * program of before ignores it.
 */
export const ConnectSignInCheckSchema = z.strictObject({
  argv: z.array(z.string().min(1)).min(1),
  prefix: z.string(),
  signedIn: z.array(z.string().min(1)).min(1),
  signedOut: z.array(z.string().min(1)).min(1),
});

/** What the terminal prints after an app's steps: the data of today's ending. */
export const ConnectEndingSchema = z.strictObject({
  parts: z.array(z.strictObject({ name: z.string(), detail: z.string() })),
  /** The program runs `argv` after the steps; `howTo` is printed. */
  signIn: z
    .strictObject({
      argv: z.array(z.string().min(1)).min(1).nullable(),
      howTo: z.string(),
      check: ConnectSignInCheckSchema.optional(),
      /**
       * `argv` runs only in a terminal: with no person at one, the program
       * runs it in a pseudo-terminal that no one sees. A program of before
       * ignores it.
       */
      terminal: z.boolean().optional(),
      /**
       * The app's own command that clears its sign-in to the gateway, with
       * no terminal. The program runs it after a connect's steps and before
       * the sign-in, and before a disconnect takes the setup off. A program
       * of before ignores it.
       */
      signOut: z.array(z.string().min(1)).min(1).optional(),
    })
    .nullable(),
  /** Printed, never run: the program starts no app. */
  launch: z.array(z.string().min(1)).min(1).nullable(),
  notes: z.array(z.string()),
});

/** One app's setup, as a redeemed ticket returns it. */
export const ConnectPlanSchema = z
  .strictObject({
    format: z.literal(CONNECT_FORMAT),
    clientId: z.enum(INSTALLER_CLIENT_IDS),
    /** A uuid from this server; any string, as the program reads it. */
    setupId: z.string().min(1),
    revision: z.number().int().nonnegative(),
    /** The origin the program redeemed on, without `/v1`. */
    baseUrl: z.string().min(1),
    deploymentId: z.string().nullable(),
    /** A step runs git (plugins and skills): the program checks it first. */
    needsGit: z.boolean(),
    steps: z.array(ConnectStepSchema),
    ending: ConnectEndingSchema,
    /**
     * The CLI grant's connect access token. It reports this setup's result,
     * refreshes its plan and revokes the grant. The long-lived refresh token
     * stays in the CLI's own credential store, never in agent configuration.
     */
    revokeToken: z.string(),
  })
  .superRefine((plan, ctx) => {
    const seen = new Set<string>();
    plan.steps.forEach((step, index) => {
      if (seen.has(step.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", index, "id"],
          message: `step id ${step.id} is used twice`,
        });
      }
      seen.add(step.id);
    });
  });

export type ConnectPlan = z.infer<typeof ConnectPlanSchema>;

// ===================================================================
// Manifest
// ===================================================================

/**
 * The bases a probe names a path by: those of a plan, and `applications`,
 * the folders of apps (`/Applications` and `{home}/Applications` on macOS),
 * where an app bundle is. Only a probe looks there: no step writes there. A
 * program of before finds nothing at a base it does not know.
 */
export const CONNECT_PROBE_PATH_BASES = [
  ...CONNECT_PATH_BASES,
  "applications",
] as const;

/** How the program finds an app on the computer. */
export const ConnectProbeSchema = z.discriminatedUnion("kind", [
  /** A program on PATH (with the PATHEXT lookup on Windows). */
  z.strictObject({ kind: z.literal("command"), name: z.string().min(1) }),
  /** A file or folder; only on the listed systems when `os` is given. */
  z.strictObject({
    kind: z.literal("path"),
    path: ConnectPathRefSchema.extend({
      base: z.enum(CONNECT_PROBE_PATH_BASES),
    }),
    os: z.array(z.enum(["macos", "linux", "windows"])).optional(),
  }),
]);

export type ConnectProbe = z.infer<typeof ConnectProbeSchema>;

/**
 * A path an app's setup may change, and who else writes it. `keeps` says what
 * keeps that writer's changes: it takes its own lock (`ownLock`), it is closed
 * first (`closedFirst`), it only reads (`readsOnly`), or it reads the file
 * again before each write (`rereads`).
 */
export const ConnectFootprintEntrySchema = z.strictObject({
  path: ConnectPathRefSchema,
  folder: z.boolean().optional(),
  writers: z.array(
    z.strictObject({
      who: z.string(),
      keeps: z.enum(["ownLock", "closedFirst", "readsOnly", "rereads"]),
    }),
  ),
});

export type ConnectFootprintEntry = z.infer<typeof ConnectFootprintEntrySchema>;

/** What a deployment tells the program before a run. Nothing in it is secret. */
export const ConnectManifestSchema = z.object({
  format: z.literal(CONNECT_FORMAT),
  /** Stable id of this deployment; every receipt stores it. */
  deploymentId: z.string().nullable(),
  /** The organization's app name, for the terminal. */
  appName: z.string(),
  /** The program this deployment serves; null without a valid manifest file. */
  programVersion: z.string().nullable(),
  /** SHA-256 of the served file for the asked target. */
  programSha256: z.string().nullable(),
  /**
   * The targets this deployment serves the macOS app for
   * (`GET /api/archestra-cli/:target/app`, Archestra.app zipped). Empty for a
   * release from before the app: a Mac then gets the bare program and its
   * terminal command. A program of before ignores it.
   */
  appTargets: z.array(z.enum(["darwin-arm64", "darwin-x86_64"])),
  /**
   * The release version of this deployment (`1.6.0`, `1.6.0-rc.1`); null
   * for a build that is no release. A program that this deployment serves
   * belongs to this release line. The program refuses to switch to a
   * deployment of a newer line than its own.
   */
  platformVersion: z.string().nullable(),
  minProgramVersion: z.string(),
  mcpToolPrefix: z.string(),
  /**
   * The optional fields that `POST /api/client-connections/result` takes.
   * A program sends `parts` and `signIn` only when both are listed: a
   * deployment of before lists none.
   */
  resultFields: z.array(z.enum(["parts", "signIn"])),
  /**
   * The optional fields that each app of `POST /api/client-connections`
   * takes. A program sends `exclude` only when it is listed: the body is
   * strict, and a deployment of before lists none.
   */
  startFields: z.array(z.enum(["exclude"])),
  /**
   * The optional fields that `POST /api/client-connections/grant` takes. A
   * program sends `lifetimeSeconds` only when it is listed: a deployment of
   * before has no such field and gives every grant the same lifetime.
   */
  grantFields: z.array(z.enum(["lifetimeSeconds"])).optional(),
  /**
   * This deployment gives a redeemed setup's fresh plan for the setup's
   * token (`POST /api/client-connections/refresh`) and takes the outcome
   * `disconnected` in a result. A deployment of before has no such field:
   * the program reads it as false, and every connect there is a first one.
   */
  setupRefresh: z.boolean(),
  /**
   * This deployment says which setups of a CLI grant still work
   * (`POST /api/client-connections/setups/check`), so the program does not
   * show an app as connected whose setup ended. Optional: a deployment of
   * before has no such field, and its program shows what its receipts say.
   */
  setupCheck: z.boolean().optional(),
  /**
   * This deployment redeems an approval for the CLI grant
   * (`POST /api/client-connections/grant`), so the program signs in with
   * one credential. Optional: a deployment of before has no such field, and
   * a program of before ignores it.
   */
  cliGrant: z.boolean().optional(),
  /**
   * The MCP bridge, the session uploads and the Nocturne polls of the program
   * authenticate with the `connect` tokens of its CLI grant, and its device
   * has no key of its own (`POST /api/desktop-devices/grant` with
   * `withoutKey`): one credential for everything. Optional: a deployment of
   * before has no such field, and its program keeps a device key.
   */
  grantDevice: z.boolean().optional(),
  apps: z.array(
    z.object({
      id: z.enum(INSTALLER_CLIENT_IDS),
      label: z.string(),
      /** Shown on the Connect page; `connect` lists only enabled apps. */
      enabled: z.boolean(),
      /** This deployment can set the app up from the terminal. */
      hasPlan: z.boolean(),
      revision: z.number().int().nonnegative(),
      minProgramVersion: z.string().nullable(),
      command: z.string().nullable(),
      detect: z.array(ConnectProbeSchema),
      footprint: z.array(ConnectFootprintEntrySchema),
      quitsApp: z.boolean(),
    }),
  ),
});

export type ConnectManifest = z.infer<typeof ConnectManifestSchema>;

/**
 * How one app's setup ended on the computer, as the program reports it:
 * - `applied`: the setup is in place.
 * - `failed`: it is not, and the deployment revokes the setup.
 * - `disconnected`: the program took the setup off the computer and kept
 *   it, with its token, to connect again. The deployment revokes nothing,
 *   and the Connect page shows the setup as not connected. Only for a
 *   deployment whose manifest has `setupRefresh`.
 */
export const ConnectResultOutcomeSchema = z.enum([
  "applied",
  "failed",
  "disconnected",
]);

export type ConnectResultOutcome = z.infer<typeof ConnectResultOutcomeSchema>;

/** The states of a part of a setup, as the program reports them. */
export const ConnectResultPartStateSchema = z.enum(["done", "needs_step"]);

/** The states of the gateway sign-in, as the program reports them. */
export const ConnectResultSignInStateSchema = z.enum([
  "done",
  "needed",
  "failed",
]);

/**
 * The optional fields of a result: the parts of the setup on the computer
 * and the gateway sign-in. A program of before sends neither.
 */
export const ConnectResultDetailsSchema = z.object({
  parts: z
    .array(
      z.object({
        part: ConnectPartSchema,
        label: z.string().max(100),
        state: ConnectResultPartStateSchema,
        detail: z.string().max(2000).optional(),
      }),
    )
    .max(16)
    .optional(),
  signIn: z
    .object({
      state: ConnectResultSignInStateSchema,
      at: z.string().max(64).optional(),
    })
    .optional(),
});

export type ConnectResultDetails = z.infer<typeof ConnectResultDetailsSchema>;

/**
 * The context file (`archestra-context-<host>.json`,
 * {@link connectContextFileName}): the file the Connect page saves beside the
 * downloaded program. It names the deployment the download came from, so no
 * command the page shows carries an address. On its first run from the
 * download folder the program reads the file beside it and makes the
 * deployment a context. Nothing in it is secret.
 */
export const ConnectContextFileSchema = z.object({
  format: z.literal(CONNECT_FORMAT),
  kind: z.literal("archestra-context"),
  /** The origin the person's browser reached the deployment at. */
  baseUrl: z.string().url(),
  /** The organization's app name, as the manifest gives it. */
  appName: z.string(),
  /** Stable id of this deployment, as the manifest gives it. */
  deploymentId: z.string().nullable(),
});

export type ConnectContextFile = z.infer<typeof ConnectContextFileSchema>;

/**
 * The start of the name of every context file. The program reads each
 * `archestra-context*.json` beside it, so a file with the name of before
 * (`archestra-context.json`) still counts.
 */
const CONNECT_CONTEXT_FILE_NAME_START = "archestra-context";

/**
 * The name the Connect page and the deployment give the context file. It
 * carries the host of the deployment at `origin`, with its port when it has
 * one (`archestra-context-acme.example.com.json`,
 * `archestra-context-127.0.0.1-3611.json`), so the files of two deployments
 * in one folder say which is which. The port is joined with `-`: Windows
 * allows no `:` in a file name.
 */
export function connectContextFileName(origin: string): string {
  let host = "";
  try {
    host = new URL(origin).host;
  } catch {
    host = "";
  }
  const slug = host
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  return slug
    ? `${CONNECT_CONTEXT_FILE_NAME_START}-${slug}.json`
    : `${CONNECT_CONTEXT_FILE_NAME_START}.json`;
}

// ===================================================================
// Constants
// ===================================================================

/**
 * The id of the profile of Archestra's setup in Claude Desktop: the same on
 * every computer (`uuid5(NAMESPACE_URL, "archestra-desktop:managed")`), as
 * Archestra's installer named it.
 */
export const CLAUDE_DESKTOP_PROFILE_ID = "aa157426-f6a9-5ac5-8471-3b30b42bbe8f";

/**
 * The setup revision of each app's plan. Same rules as
 * `STARTUP_GUARD_FORMAT_VERSION`: it only goes up, by one, when a plan changes
 * in a way computers already connected should apply. Only a strictly higher
 * number shows "Update available", so a rollback stays silent. 0: no plan yet.
 */
export const CONNECTION_SETUP_REVISION: Record<InstallerClientId, number> = {
  "claude-code": 2,
  cursor: 0,
  codex: 3,
  chatgpt: 1,
  "claude-desktop": 1,
  antigravity: 1,
  "copilot-cli": 0,
  opencode: 0,
  kilo: 0,
  pi: 0,
  "kimi-code": 0,
  "grok-build": 0,
};

/**
 * The model catalog of a ChatGPT setup with the LLM proxy, in Codex's folder.
 * `config.toml` names it by this name alone: Codex for Windows and the
 * desktop app's Codex in WSL read the same folder, and neither can open the
 * other's absolute path. The installer script of before used the same name.
 */
export const CHATGPT_MODEL_CATALOG_FILE = "archestra-direct-model-catalog.json";

/** The first program version with `connect`; the Connect page shows its commands from it on. */
export const CONNECT_MIN_PROGRAM_VERSION = "0.2.0";

/** The program version each app's plan needs, when it needs more than the minimum. */
export const CONNECT_APP_MIN_PROGRAM_VERSION: Partial<
  Record<InstallerClientId, string>
> = {
  "claude-code": "0.2.0",
  codex: "0.3.0",
  chatgpt: "0.5.13",
  "claude-desktop": "0.5.13",
  antigravity: "0.5.15",
};

/**
 * The systems on which the program sets an app up, for an app whose plan is
 * not for every system. Elsewhere the app stays one of the Connect page.
 * ChatGPT on Windows may run Codex in WSL, which reads the same
 * `config.toml` and can run neither a helper of `cmd` nor read Windows
 * Credential Manager: only the installer script handles that today.
 * Claude Desktop: the program closes and starts the app and writes where
 * the app keeps its files, and both were tried on macOS only.
 */
export const CONNECT_APP_PLAN_PLATFORMS: Partial<
  Record<InstallerClientId, ReadonlyArray<"macos" | "linux" | "windows">>
> = {
  chatgpt: ["macos"],
  "claude-desktop": ["macos"],
};

/**
 * Whether a program version is at least `minimum`, by their
 * `major.minor.patch` (a leading "v" is ignored). A prerelease of a version
 * is older than the version itself. A version that is not one is never new
 * enough.
 */
export function programVersionAtLeast(
  version: string,
  minimum: string,
): boolean {
  const have = parseProgramVersion(version);
  const need = parseProgramVersion(minimum);
  if (!have || !need) return false;
  for (let i = 0; i < 3; i++) {
    if (have.core[i] !== need.core[i]) return have.core[i] > need.core[i];
  }
  return !have.prerelease || need.prerelease;
}

/**
 * Whether this deployment sets an app up with `archestra connect`: it serves
 * a program at least as new as the app's plan needs, and it has the plan.
 * The Connect page, the Disconnect dialog and the setup documents show the
 * program's commands only then, and today's commands otherwise.
 */
export function connectCommandReady(params: {
  programVersion: string | null;
  minProgramVersion: string;
  hasPlan: boolean;
}): boolean {
  return (
    params.hasPlan &&
    params.programVersion !== null &&
    programVersionAtLeast(params.programVersion, params.minProgramVersion)
  );
}

/**
 * Whether the `archestra` program accepts `url` as the address of a
 * deployment: an `https://` URL, or an `http://` URL on the same computer
 * (`localhost`, `127.0.0.0/8`, `[::1]`). The program refuses every other
 * address (`is_secure_base_url` in `desktop/src/bridge/config.rs`):
 * over `http://` to another computer, anyone on the network could change the
 * setups it receives. The Connect page offers `archestra connect` only for an
 * address the program accepts, and today's command otherwise.
 */
export function programAcceptsDeploymentUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === "https:") return parsed.hostname !== "";
  if (parsed.protocol !== "http:") return false;
  // The URL parser writes the host in lower case, an IPv4 address in its
  // dotted form ("127.1" becomes "127.0.0.1") and an IPv6 address in its
  // shortest form inside brackets.
  const host = parsed.hostname;
  return (
    host === "localhost" ||
    host === "[::1]" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

/** The only program besides `git` a plan step may run for each app. */
export const CONNECT_APP_COMMAND: Record<InstallerClientId, string | null> = {
  "claude-code": "claude",
  cursor: null,
  codex: "codex",
  // The desktop app has no command of its own: its local conversations run
  // Codex and read Codex's settings, which the `codex` command changes.
  chatgpt: "codex",
  "claude-desktop": null,
  // The command of Antigravity's CLI. No step runs it: the app and the CLI
  // read the same files.
  antigravity: "agy",
  "copilot-cli": "copilot",
  opencode: "opencode",
  kilo: "kilo",
  pi: "pi",
  "kimi-code": "kimi",
  "grok-build": "grok",
};

/**
 * How the program finds each app. Apps without a plan get best-effort probes:
 * they are only listed with a pointer to the Connect page.
 */
export const CONNECT_APP_DETECT: Record<InstallerClientId, ConnectProbe[]> = {
  "claude-code": [
    command("claude"),
    path("home", ".local/bin/claude"),
    path("home", ".claude/local/claude"),
  ],
  cursor: [command("cursor"), path("home", ".cursor")],
  // The command, or where Codex's own installer puts it. Not `~/.codex`:
  // Codex in an editor makes that folder with a program of its own, and the
  // setup runs `codex`.
  codex: [
    command("codex"),
    path("home", ".local/bin/codex", ["macos", "linux"]),
    path("home", "AppData/Local/Programs/OpenAI/Codex/bin/codex.exe", [
      "windows",
    ]),
  ],
  chatgpt: [
    // The app, of any version (`com.openai.codex` today, `com.openai.chat`
    // before), then the folder of the app of before.
    path("applications", "ChatGPT.app", ["macos"]),
    path("home", "Library/Application Support/com.openai.chat", ["macos"]),
    // Windows has the app from the Store: the name of its program and the
    // folders of its package, under its name of today and its name of before.
    path("home", "AppData/Local/Microsoft/WindowsApps/chatgpt-desktop.exe", [
      "windows",
    ]),
    path("home", "AppData/Local/Packages/OpenAI.Codex_2p2nqsd0c76g0", [
      "windows",
    ]),
    path(
      "home",
      "AppData/Local/Packages/OpenAI.ChatGPT-Desktop_2p2nqsd0c76g0",
      ["windows"],
    ),
  ],
  "claude-desktop": [
    // The app, then the folder of its data.
    path("applications", "Claude.app", ["macos"]),
    path("home", "Library/Application Support/Claude", ["macos"]),
    // Windows: the folder of the installer of before, then the app as a
    // package: the name of its program and its folder.
    path("home", "AppData/Roaming/Claude", ["windows"]),
    path("home", "AppData/Local/AnthropicClaude", ["windows"]),
    path("home", "AppData/Local/Microsoft/WindowsApps/claude-desktop.exe", [
      "windows",
    ]),
    path("home", "AppData/Local/Packages/Claude_pzs8sxrjxfjjc", ["windows"]),
  ],
  // The CLI, the app or the IDE: all three read one MCP configuration and one
  // folder of plugins. Not `~/.gemini`: Gemini CLI has that folder too.
  antigravity: [
    command("agy"),
    path("home", ".local/bin/agy", ["macos", "linux"]),
    path("home", "AppData/Local/agy/bin/agy.exe", ["windows"]),
    // The one that the extension of VS Code keeps for itself.
    path("home", ".gemini/bin/agy", ["macos", "linux"]),
    path("home", ".gemini/bin/agy.exe", ["windows"]),
    path("applications", "Antigravity.app", ["macos"]),
    path("applications", "Antigravity IDE.app", ["macos"]),
    path("home", "AppData/Local/Programs/Antigravity", ["windows"]),
    path("home", "AppData/Local/Programs/Antigravity IDE", ["windows"]),
    path("home", "Applications/Antigravity.AppImage", ["linux"]),
    command("antigravity-app"),
    command("antigravity"),
    command("antigravity-ide"),
  ],
  "copilot-cli": [command("copilot"), path("home", ".copilot")],
  opencode: [command("opencode"), path("home", ".config/opencode")],
  kilo: [command("kilo"), path("home", ".config/kilo")],
  pi: [command("pi"), path("home", ".pi")],
  "kimi-code": [command("kimi"), path("home", ".kimi")],
  "grok-build": [command("grok"), path("home", ".grok")],
};

/**
 * Every path an app's plan may change. The program refuses a step whose path
 * is outside it. Profile files are not listed: a `profileBlock` step is always
 * allowed.
 */
export const CONNECT_APP_FOOTPRINT: Partial<
  Record<InstallerClientId, ConnectFootprintEntry[]>
> = {
  "claude-code": [
    // Claude Code takes a lock folder next to each of these files.
    footprint("claudeConfigHome", ".claude.json", claudeCodeLocks()),
    footprint("claudeConfigDir", "settings.json", claudeCodeLocks()),
    footprint(
      "claudeConfigDir",
      "plugins/known_marketplaces.json",
      claudeCodeLocks(),
    ),
    footprint(
      "claudeConfigDir",
      "plugins/installed_plugins.json",
      claudeCodeLocks(),
    ),
    {
      ...footprint(
        "claudeConfigDir",
        "plugins/marketplaces",
        claudeCodeLocks(),
      ),
      folder: true,
    },
    // The launch check's own files: nothing else writes them.
    { ...footprint("archestraDir", "connect/startup", []), folder: true },
    // Today's startup guard and its files, removed when an older setup is
    // taken over.
    { ...footprint("archestraDir", "claude", []), folder: true },
    footprint("archestraDir", "claude-startup-guard.sh", []),
    footprint("archestraDir", "claude-startup-guard.ps1", []),
  ],
  codex: [
    // Codex reads config.toml again before each change it makes.
    footprint("codexHome", "config.toml", codexRereads()),
    {
      ...footprint("codexHome", ".tmp/marketplaces", codexRereads()),
      folder: true,
    },
    { ...footprint("codexHome", "plugins", codexRereads()), folder: true },
    // The launch check's own files: nothing else writes them.
    { ...footprint("archestraDir", "connect/startup", []), folder: true },
    // Today's startup guard, removed when an older setup is taken over.
    footprint("archestraDir", "codex-startup-guard.sh", []),
    footprint("archestraDir", "codex-startup-guard.ps1", []),
  ],
  // The desktop app's local conversations read Codex's folder.
  chatgpt: [
    footprint("codexHome", "config.toml", codexRereads()),
    // The model catalog for direct tool calls: only the program writes it.
    footprint("codexHome", CHATGPT_MODEL_CATALOG_FILE, []),
    {
      ...footprint("codexHome", ".tmp/marketplaces", codexRereads()),
      folder: true,
    },
    { ...footprint("codexHome", "plugins", codexRereads()), folder: true },
  ],
  "claude-desktop": [
    // Claude Desktop reads its profiles at its start: the program closes it
    // first.
    footprint("claudeDesktopDir", "configLibrary/_meta.json", desktopClosed()),
    footprint(
      "claudeDesktopDir",
      `configLibrary/${CLAUDE_DESKTOP_PROFILE_ID}.json`,
      desktopClosed(),
    ),
    footprint(
      "claudeDesktopDir",
      "claude_desktop_config.json",
      desktopClosed(),
    ),
    // With the LLM proxy off: the gateway as a local MCP server, in the file
    // Desktop reads while it is signed in to Claude.ai.
    footprint(
      "claudeDesktopStandardDir",
      "claude_desktop_config.json",
      desktopClosed(),
    ),
    // The allow rules of the guardrail helpers, for Desktop's Code sessions.
    footprint("claudeConfigDir", "settings.json", claudeCodeLocks()),
  ],
  antigravity: [
    footprint("home", ".gemini/config/mcp_config.json", antigravityRereads()),
    footprint(
      "home",
      ".gemini/antigravity-cli/settings.json",
      antigravityRereads(),
    ),
    {
      ...footprint("home", ".gemini/config/plugins", antigravityRereads()),
      folder: true,
    },
  ],
};

/** Whether setting the app up closes it first. */
export const CONNECT_APP_QUITS: Partial<Record<InstallerClientId, boolean>> = {
  "claude-code": false,
  codex: false,
  // The person restarts the app after the setup: the program closes nothing.
  chatgpt: false,
  // It reads its MCP servers again on request, and its skills at each turn.
  antigravity: false,
  cursor: true,
  "claude-desktop": true,
};

// ===================================================================
// Internal helpers
// ===================================================================

function parseProgramVersion(
  version: string,
): { core: [number, number, number]; prerelease: boolean } | null {
  const match =
    /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.exec(
      version.trim(),
    );
  if (!match) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] !== undefined,
  };
}

function isPlainRelativePath(rel: string): boolean {
  if (rel === "") return true;
  if (rel.includes("\\") || rel.includes("\0")) return false;
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) return false;
  return rel
    .split("/")
    .every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function command(name: string): ConnectProbe {
  return { kind: "command", name };
}

function path(
  base: (typeof CONNECT_PROBE_PATH_BASES)[number],
  rel: string,
  os?: Array<"macos" | "linux" | "windows">,
): ConnectProbe {
  return { kind: "path", path: { base, rel }, ...(os ? { os } : {}) };
}

function claudeCodeLocks(): ConnectFootprintEntry["writers"] {
  return [{ who: "Claude Code", keeps: "ownLock" }];
}

function desktopClosed(): ConnectFootprintEntry["writers"] {
  return [{ who: "Claude Desktop", keeps: "closedFirst" }];
}

function antigravityRereads(): ConnectFootprintEntry["writers"] {
  return [{ who: "Antigravity", keeps: "rereads" }];
}

function codexRereads(): ConnectFootprintEntry["writers"] {
  return [{ who: "Codex", keeps: "rereads" }];
}

function footprint(
  base: ConnectPathRef["base"],
  rel: string,
  writers: ConnectFootprintEntry["writers"],
): ConnectFootprintEntry {
  return { path: { base, rel }, writers };
}
