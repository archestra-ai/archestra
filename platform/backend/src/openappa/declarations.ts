import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type {
  ComposeBatteryInput,
  ComposedPolicy,
  ComposePolicyInput,
  DispatchPolicy,
  HelperBindingInput,
  LineRefusal,
  BatteryPackage as NativeBatteryPackage,
  PolicyDeclarations,
  TokenEnvReader,
} from "@archestra/openappa-rs";
import { GOOGLE_DRIVE_MCP_URL } from "@archestra/shared";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { LRUCacheManager } from "@/cache-manager";
import config from "@/config";
import logger from "@/logging";
import GuardrailsDeploymentModel from "@/models/guardrails-deployment";
import OpenAppaBatteryPackageModel from "@/models/openappa-battery-package";
import OpenAppaCredentialBindingModel from "@/models/openappa-credential-binding";
import { OpenappaCredentialError } from "@/openappa/failure";
import {
  OPENAPPA_ARCHESTRA_ANNOTATOR_PATH,
  OPENAPPA_HELPERS_PREFIX,
} from "@/routes/route-paths";
import { resolveCredentialValue } from "@/services/credentials";
import {
  type ExpandedRoot,
  openappaRepositoryIncludes,
} from "@/services/openappa-github-access";
import { ApiError } from "@/types";
import type {
  BatteryPackageFile,
  BatterySource,
  CredentialSource,
} from "@/types/openappa-batteries";
import { mapWithConcurrency } from "@/utils/concurrency";
import { archestraAudience } from "./archestra-audience";
import {
  type DeployedBattery,
  declaredAnnotators,
  declaredCredentials,
  WORKSPACE_BATTERY,
  WORKSPACE_DIRECTORY,
} from "./battery-target";
import {
  withHostClientCodingAliases,
  withHostClientToolRules,
  withHostToolRules,
} from "./host-tool-rules";
import { parsePolicyToml } from "./policy-text";
import type { RepositoryBatteries } from "./repository-batteries";

/** How each resolved entry deploys here, by its `include` spelling. */
export type DeployedEntries = ReadonlyMap<string, DeployedBattery>;

/** One `include` entry, classified by its spelling and resolved to its bytes. */
export type EntryResolution = {
  /** The entry as the root document spells it. */
  entry: string;
  name: string;
  line: number;
  source: BatterySource;
  /** The content hash the entry spells; null for the bundled spelling. */
  packageHash: string | null;
  /** The battery the entry resolves to, null when nothing answers it. */
  battery: NativeBatteryPackage | null;
};

/** One `aliases.mcp` binding as the root authors it. */
export type AliasDeclaration = {
  namespace: string;
  servers: string[];
  line: number;
};

/** What a root document declares about its batteries, resolved against this organization. */
export type PolicyResolution = {
  entries: EntryResolution[];
  aliases: AliasDeclaration[];
  /** The `[credentials]` table: helper variable → runtime credential key. */
  credentials: Record<string, string>;
  /** The annotators the root's own tool rules route calls to. */
  routedAnnotators: string[];
  /** Every root external or profile naming a `token_env`, by reader identity. */
  tokenEnvReaders: TokenEnvReader[];
  /**
   * Everything wrong with the declarations themselves: a shape the reader could
   * not make sense of, and an entry spelled outside the two admitted forms.
   */
  errors: string[];
};

/**
 * A root document as the host composes it: the stored text with the stored
 * bindings applied for every variable an included battery reads and the text
 * itself does not bind. The content is never saved.
 */
type BoundPolicy = {
  content: string;
  resolution: PolicyResolution;
  credentialSource: Record<string, CredentialSource>;
  /** The repository files folded into `content`, when the root includes any. */
  included?: ExpandedRoot["included"];
  /** Why they could not be folded in; `content` then leaves them out. */
  foldErrors?: string[];
  /** The policy repository's own batteries the root includes, by content hash. */
  repositoryBatteries: RepositoryBatteries;
};

/**
 * One credential value reaching code outside the platform: a battery's helper
 * sandbox (`battery` is the name an include entry resolves to) or a root external
 * or profile the runtime authenticates with it (`battery` is the reader's
 * identity, its `externals` path and binding), a variable it reads, and the store
 * key the `[credentials]` table binds to that variable.
 */
type Grant = { battery: string; variable: string; key: string };

/** The grants `next` holds that `previous` did not, key changes included. */
export function addedGrants(
  previous: readonly Grant[],
  next: readonly Grant[],
): Grant[] {
  const before = new Map(previous.map((grant) => [grantKey(grant), grant.key]));
  return next.filter((grant) => before.get(grantKey(grant)) !== grant.key);
}

/** The include entry spelling a bundled battery of this name. */
export function bundledEntry(name: string): string {
  return `batteries/${name}/appa.toml`;
}

/** The include entry spelling one stored package, by the bytes it holds. */
export function uploadedEntry(params: {
  name: string;
  contentHash: string;
}): string {
  return `batteries/${params.name}@sha256-${params.contentHash}/appa.toml`;
}

/** The identity of a package's bytes; the store is unique by it per organization. */
export function packageContentHash(files: BatteryPackageFile[]): string {
  return createHash("sha256").update(JSON.stringify(files)).digest("hex");
}

/**
 * The battery declarations of a root document: reading them, resolving every
 * include entry to the exact bytes it spells, and turning the resolution into the
 * inputs the addon composes from.
 *
 * Resolution is exact. A bundled spelling resolves to the bundled battery of that
 * name at the current pin and to nothing else; a hashed spelling resolves to the
 * organization's stored package with exactly that content hash, whose manifest must
 * name the same battery, or to a battery of the policy repository's own the caller
 * read. There is no by-name fallback and an upload never shadows a bundled battery.
 */
class OpenAppaDeclarations {
  /** Presented by the runtime on every helper consult; minted at boot, never stored. */
  readonly bridgeToken = randomBytes(32).toString("hex");
  /** The bundled list is immutable per binary; crossing napi copies every file. */
  private bundled: Promise<NativeBatteryPackage[]> | null = null;
  /** Inspected packages by content hash: the bytes fix the result. */
  private readonly inspected = new LRUCacheManager<NativeBatteryPackage>({
    maxSize: 32,
    maxBytes: 64 * 1024 * 1024,
    sizeOf: (battery) =>
      battery.files.reduce((total, file) => total + file.text.length, 0),
    defaultTtl: 0,
  });
  /** Declarations of effective documents by content hash: the bytes fix the result. */
  private readonly effective = new LRUCacheManager<PolicyDeclarations>({
    maxSize: 64,
    defaultTtl: 0,
  });

  /**
   * Publishes the bridge bearer where the runtime reads it, and answers the
   * variable a composition must name for it. The `builtin = "archestra"`
   * annotator's endpoint is published beside it: the addon posts there with
   * the same bearer.
   *
   * The addon resolves the host's own `APPA_ARCHESTRA_*` variables from this
   * process's environment and refuses a document whose variable is unset, so
   * every caller about to cross into the addon publishes the value first
   * instead of relying on an earlier import.
   */
  publishBridgeToken(): string {
    process.env[OPENAPPA_BRIDGE_TOKEN_ENV] = this.bridgeToken;
    process.env.APPA_ARCHESTRA_HELPERS_URL = helpersUrl();
    process.env[OPENAPPA_ARCHESTRA_ANNOTATOR_URL_ENV] =
      `http://127.0.0.1:${config.api.port}${OPENAPPA_ARCHESTRA_ANNOTATOR_PATH}`;
    // Default for an omitted `externals.max_body_bytes`. An explicit policy
    // value is applied first and is not overwritten.
    process.env[OPENAPPA_MAX_BODY_BYTES_ENV] = String(config.api.bodyLimit);
    return OPENAPPA_BRIDGE_TOKEN_ENV;
  }

  /** Whether an `Authorization` header carries this process's bridge bearer. */
  presentsBridgeToken(authorization: string | undefined): boolean {
    const expected = Buffer.from(`Bearer ${this.bridgeToken}`);
    const presented = Buffer.from(authorization ?? "");
    return (
      presented.length === expected.length &&
      timingSafeEqual(presented, expected)
    );
  }

  /** Read a root document's declarations and resolve every include entry. */
  async resolve(params: {
    organizationId: string;
    content: string;
    /** The policy repository's batteries `content` spells by their hash. */
    repositoryBatteries?: RepositoryBatteries;
  }): Promise<PolicyResolution> {
    const { repositoryBatteries } = params;
    const native = await loadNative();
    const declarations = await native.parseOpenappaDeclarations(params.content);
    const errors = [...declarations.errors];
    const declared: Array<{
      entry: string;
      line: number;
      spelling: EntrySpelling;
    }> = [];
    for (const include of declarations.include) {
      // A repository file is the host's to fold in before composing, not a
      // battery; resolveWithBindings folds it.
      if (openappaRepositoryIncludes.isRepositoryFile(include.entry)) continue;
      const spelling = classify(include.entry);
      if (!spelling) {
        errors.push(
          `include (line ${include.line}): ${JSON.stringify(include.entry)} is neither batteries/<name>/appa.toml nor batteries/<name>@sha256-<hash>/appa.toml`,
        );
        continue;
      }
      if (
        spelling.packageHash !== null &&
        repositoryBatteries?.has(spelling.packageHash)
      )
        spelling.source = "repository";
      declared.push({ entry: include.entry, line: include.line, spelling });
    }
    // Entries resolve against the bundle and the package store independently,
    // so they are resolved together, a few at a time: each is a store read and
    // a native inspection. The document's order is what is returned.
    const settled = await mapWithConcurrency(
      declared,
      RESOLVE_CONCURRENCY,
      ({ spelling }) =>
        this.resolveSpelling({
          organizationId: params.organizationId,
          ...spelling,
          repositoryBatteries,
        }),
    );
    const batteries = settled.map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
    const entries: EntryResolution[] = declared.map(
      ({ entry, line, spelling }, index) => ({
        entry,
        line,
        ...spelling,
        battery: batteries[index] ?? null,
      }),
    );
    return {
      entries,
      aliases: [
        ...declarations.serverAliases,
        ...ownServerAliases(entries, declarations.serverAliases),
      ],
      credentials: Object.fromEntries(
        declarations.credentials.map(({ variable, key }) => [variable, key]),
      ),
      routedAnnotators: declarations.routedAnnotators,
      tokenEnvReaders: declarations.tokenEnvReaders,
      errors,
    };
  }

  /**
   * The annotators the batteries `content` includes declare, by name, with
   * the battery that declares each. A battery that does not resolve declares
   * none here; resolving the root says why.
   */
  async batteryHelpers(params: {
    organizationId: string;
    content: string;
  }): Promise<Map<string, string>> {
    const include = parsePolicyToml(params.content)?.include;
    const spellings = (Array.isArray(include) ? include : []).flatMap(
      (entry) => {
        const spelling = typeof entry === "string" ? classify(entry) : null;
        return spelling ? [spelling] : [];
      },
    );
    const settled = await mapWithConcurrency(
      spellings,
      RESOLVE_CONCURRENCY,
      (spelling) =>
        this.resolveSpelling({
          organizationId: params.organizationId,
          ...spelling,
        }),
    );
    const helpers = new Map<string, string>();
    for (const result of settled)
      if (result.status === "fulfilled" && result.value)
        for (const name of declaredAnnotators(result.value))
          helpers.set(name, result.value.name);
    return helpers;
  }

  /**
   * Resolve a root document with the organization's stored bindings applied.
   * A `[credentials]` line in the text wins; a stored binding fills a variable
   * the text leaves out, and only when an included battery reads it, since the
   * runtime refuses a `[credentials]` variable no helper reads.
   */
  async resolveWithBindings(params: {
    organizationId: string;
    content: string;
    /** Batteries read elsewhere than the accepted commit, for a text already expanded. */
    repositoryBatteries?: RepositoryBatteries;
  }): Promise<BoundPolicy> {
    const { organizationId } = params;
    // The repository files the root includes are folded in first: everything
    // after this composes a root whose include list names batteries alone.
    // Files that cannot be read resolve the root without them and say why; a
    // composition refuses such a root, so the last one that opened stays.
    const expanded = await openappaRepositoryIncludes.expand(params);
    const failed = expanded.errors.length > 0;
    const content = failed
      ? openappaRepositoryIncludes.withoutFiles(params.content)
      : expanded.content;
    const repositoryBatteries = new Map([
      ...(params.repositoryBatteries ?? []),
      ...expanded.batteries,
    ]);
    const included = {
      repositoryBatteries,
      ...(failed
        ? { foldErrors: expanded.errors }
        : expanded.included.length > 0
          ? { included: expanded.included }
          : {}),
    };
    const [resolution, bindings] = await Promise.all([
      this.resolve({ organizationId, content, repositoryBatteries }),
      OpenAppaCredentialBindingModel.list(organizationId),
    ]);
    const credentialSource: Record<string, CredentialSource> =
      Object.fromEntries(
        Object.keys(resolution.credentials).map((variable) => [
          variable,
          "policy",
        ]),
      );
    const read = new Set(
      resolution.entries.flatMap((entry) =>
        entry.battery ? declaredCredentials(entry.battery) : [],
      ),
    );
    const filling = bindings.filter(
      (binding) =>
        read.has(binding.variable) && !(binding.variable in credentialSource),
    );
    if (filling.length === 0)
      return { content, resolution, credentialSource, ...included };
    const native = await loadNative();
    const edited = await native.editOpenappaPolicy(
      content,
      filling.map((binding) => ({
        kind: "setCredential",
        variable: binding.variable,
        key: binding.credentialKey,
      })),
    );
    if (edited.content === undefined || edited.content === null) {
      logger.warn(
        { organizationId, errors: edited.errors },
        "OpenAPPA credential bindings could not be applied to the policy",
      );
      return { content, resolution, credentialSource, ...included };
    }
    return {
      ...included,
      content: edited.content,
      resolution: {
        ...resolution,
        credentials: {
          ...resolution.credentials,
          ...Object.fromEntries(
            filling.map((binding) => [binding.variable, binding.credentialKey]),
          ),
        },
      },
      credentialSource: {
        ...credentialSource,
        ...Object.fromEntries(
          filling.map((binding) => [binding.variable, "binding" as const]),
        ),
      },
    };
  }

  /**
   * Why an authored root document may not name credentials.
   *
   * Temporary, until credentials and Git sync are designed together: the stored
   * bindings are the only place a credential key is set. A `[credentials]` line
   * in the text would let whoever writes the policy, a repository commit
   * included, hand a credential to code. A root `token_env` would read a bound
   * variable into an external the text points anywhere, and without
   * `[credentials]` lines it has no other way to get a value, so the root's own
   * externals and profiles take no token for now.
   */
  async credentialErrors(content: string): Promise<string[]> {
    const native = await loadNative();
    const declarations = await native.parseOpenappaDeclarations(content);
    return [
      ...declarations.credentials.map(
        ({ variable, line }) =>
          `[credentials] (line ${line}): remove ${variable} from the policy text and bind it with bind_guardrails_credential or on the Batteries page. Credentials are set only outside the policy text for now.`,
      ),
      ...declarations.tokenEnvReaders.map(
        ({ variable, reader }) =>
          `${reader}: remove token_env = "${variable}". The policy's own externals and profiles cannot read a credential for now; only batteries can, through bindings.`,
      ),
    ];
  }

  /**
   * The battery an install row serves, by the bytes the row records: a row with no
   * package hash serves the bundled battery of its name.
   */
  async resolveInstalled(params: {
    organizationId: string;
    name: string;
    packageHash: string | null;
  }): Promise<NativeBatteryPackage | null> {
    return this.resolveSpelling({
      organizationId: params.organizationId,
      name: params.name,
      source: params.packageHash === null ? "bundled" : "upload",
      packageHash: params.packageHash,
    });
  }

  /**
   * The newest stored version of a battery name that still validates. A version
   * whose bytes no longer inspect is not the organization's battery any more, so
   * the search walks back through the older versions rather than reporting the
   * name as having no package at all.
   */
  async resolveNewestStored(params: {
    organizationId: string;
    name: string;
    /** The newest version, when the caller already knows it; tried first. */
    newest?: string;
  }): Promise<{ contentHash: string; battery: NativeBatteryPackage } | null> {
    const { organizationId, name } = params;
    const tried = new Set<string>();
    const attempt = async (contentHash: string) => {
      tried.add(contentHash);
      const battery = await this.resolveSpelling({
        organizationId,
        name,
        source: "upload",
        packageHash: contentHash,
      });
      return battery ? { contentHash, battery } : null;
    };
    if (params.newest) {
      const resolved = await attempt(params.newest);
      if (resolved) return resolved;
    }
    for (const stored of await OpenAppaBatteryPackageModel.listByName({
      organizationId,
      name,
    })) {
      if (tried.has(stored.contentHash)) continue;
      const resolved = await attempt(stored.contentHash);
      if (resolved) return resolved;
    }
    return null;
  }

  /**
   * The batteries to compose for a resolution: every entry in the order the root
   * spells it, an entry that resolves to nothing — or to a battery the host holds
   * back — composing as an empty battery under its name so one stale entry never
   * takes the whole policy down.
   */
  composeInputs(params: {
    entries: readonly EntryResolution[];
    deployed: DeployedEntries;
    /** The helper endpoint for a battery, null when it runs none, or the stub. */
    helpers: (
      entry: EntryResolution,
      deployed: DeployedBattery,
    ) => HelperBindingInput | null | "stub";
  }): ComposeBatteryInput[] {
    return params.entries.map((entry) => {
      const deployed = params.deployed.get(entry.entry);
      const helpers = deployed ? params.helpers(entry, deployed) : "stub";
      return helpers === "stub" || !deployed
        ? { entry: entry.entry, name: entry.name, policy: STUB_POLICY }
        : {
            entry: entry.entry,
            name: entry.name,
            policy: deployed.basePolicy,
            ...(deployed.target
              ? { targetPolicy: deployed.target.policy }
              : {}),
            ...(helpers === null ? {} : { helpers }),
          };
    });
  }

  /**
   * Compose a document for its own sake: the same composition the recompose makes,
   * with the helper endpoints pointed at a placeholder, since a document that is
   * only being checked has no derived install row to serve its helpers from. A
   * composition that returns content is a successful validation. The batteries
   * named in `held` compose as the empty battery, as a deployment holding them
   * back composes them. A replay that consults the helpers passes
   * `helperOwner`, the install id each battery's endpoints name instead.
   */
  async composeForCheck(params: {
    root: string;
    resolution: PolicyResolution;
    deployed: DeployedEntries;
    held?: ReadonlySet<string>;
    memberRosters?: Record<string, Record<string, string>>;
    helperOwner?: (entry: EntryResolution, deployed: DeployedBattery) => string;
  }): Promise<ComposedPolicy & { input: ComposePolicyInput }> {
    const native = await loadNative();
    const tokenEnv = this.publishBridgeToken();
    const batteries = this.composeInputs({
      entries: params.resolution.entries,
      deployed: params.deployed,
      helpers: (entry, deployed) => {
        if (params.held?.has(entry.name)) return "stub";
        if (deployed.externals.length === 0) return null;
        const owner =
          params.helperOwner?.(entry, deployed) ?? CHECKED_HELPER_OWNER;
        return { urlBase: helperUrlBase(owner), tokenEnv };
      },
    });
    const augmentedRoot = withHostClientToolRules({
      root: withHostClientCodingAliases({
        root: params.root,
        batteries,
      }),
      batteries,
      originalRoot: params.root,
    });
    let input: ComposePolicyInput = {
      root: augmentedRoot,
      memberRosters: params.memberRosters,
      batteries,
    };
    let composed = await native.composeOpenappaPolicy(input);
    if ((composed.content ?? null) === null && augmentedRoot !== params.root) {
      input = { ...input, root: params.root };
      composed = await native.composeOpenappaPolicy(input);
    }
    // A check answers as the served composition does, its host tool rules (yell
    // and the peer read) included.
    const content = composed.content ?? null;
    return content === null
      ? { ...composed, input }
      : {
          ...composed,
          input,
          content: await withHostToolRules({
            composed: content,
            serverName: archestraMcpBranding.serverName,
            validate: (text) => native.validateHostedOpenappaPolicy(text),
          }),
        };
  }

  /**
   * What a save says about the lines a composed document serves besides
   * Enforce: a line that cannot carry its approvers serves the document alone,
   * and sessions meant for it follow Enforce. Composed under `settings`, or
   * under the stored enforced marks for every line, as a dispatch composes it.
   */
  async lineWarnings(
    content: string,
    settings?: {
      enforcedMarks: string[];
      lines: ReadonlySet<LineRefusal["variant"]>;
    },
  ): Promise<string[]> {
    const native = await loadNative();
    const enforcedMarks =
      settings?.enforcedMarks ??
      (await GuardrailsDeploymentModel.get()).enforcedMarks ??
      [];
    const { refusals, withheld } = await native.checkOpenappaLines(
      content,
      enforcedMarks,
      settings && [...settings.lines],
    );
    return [
      ...refusals.map(({ variant, error }) =>
        variant === "observe"
          ? `Observe can't run with this policy, so new sessions follow Enforce: ${error}`
          : `Automatic approval for requests a person would answer can't run with this policy, so those requests still ask a person: ${error}`,
      ),
      ...withheld.map(
        ({ mark, enforcedTools, otherTools }) =>
          `Mark ${JSON.stringify(mark)} is withheld because ${toolList("the enforced", enforcedTools)} may require it, so the approvers Observe and automatic approval add skip it for every tool, including ${toolList("untagged", otherTools)}.`,
      ),
    ];
  }

  /**
   * The document with the values of the credentials the runtime reads itself:
   * the `[credentials]` variables an external or profile names as its
   * `token_env`, resolved for the organization now, so a value set, rotated or
   * removed since the last dispatch reaches this one. A variable with no
   * binding or no organization value is left out; a bound one that cannot be
   * resolved rejects.
   */
  async dispatchPolicy(params: {
    organizationId: string;
    content: string;
  }): Promise<DispatchPolicy> {
    const { organizationId, content } = params;
    const contentHash = createHash("sha256").update(content).digest("hex");
    let declarations = this.effective.get(contentHash);
    if (!declarations) {
      const native = await loadNative();
      declarations = await native.parseOpenappaDeclarations(content);
      this.effective.set(contentHash, declarations);
    }
    const keys = new Map(
      declarations.credentials.map(({ variable, key }) => [variable, key]),
    );
    const bound = declarations.runtimeCredentials.flatMap((variable) => {
      const key = keys.get(variable);
      return key ? [{ variable, key }] : [];
    });
    const outcomes = await Promise.allSettled(
      bound.map(({ key }) =>
        resolveCredentialValue({
          organizationId,
          credentialId: key,
          scope: "organization",
        }),
      ),
    );
    const credentials: Record<string, string> = {};
    const failures: { variable: string; error: unknown }[] = [];
    outcomes.forEach((outcome, index) => {
      const { variable } = bound[index];
      if (outcome.status === "fulfilled") {
        if (outcome.value !== null) credentials[variable] = outcome.value;
        return;
      }
      logger.warn(
        { organizationId, variable, error: outcome.reason },
        "OpenAPPA runtime credential could not be resolved",
      );
      failures.push({ variable, error: outcome.reason });
    });
    const [failed] = failures;
    if (failed) {
      // A bound credential that cannot be read fails the dispatch rather than
      // running it as though the credential were unset. Only a refused
      // binding is the organization's to fix; any other failure stays
      // retryable.
      if (failed.error instanceof ApiError && failed.error.statusCode === 400)
        throw new OpenappaCredentialError(failed.variable, failed.error);
      throw failed.error;
    }
    return { content, credentials };
  }

  /**
   * Every grant a resolution holds: resolved batteries × declared variables × the
   * table, and the root's own readers. A battery is granted what any target it
   * may deploy as reads, since which one it takes moves without a policy write.
   */
  grants(resolution: PolicyResolution): Grant[] {
    const grants: Grant[] = [];
    for (const entry of resolution.entries) {
      if (!entry.battery) continue;
      for (const variable of declaredCredentials(entry.battery)) {
        const key = resolution.credentials[variable];
        if (key) grants.push({ battery: entry.name, variable, key });
      }
    }
    return [...grants, ...this.rootGrants(resolution)];
  }

  /** The grants the runtime itself sends: a root reader × the key its variable is bound to. */
  rootGrants(resolution: PolicyResolution): Grant[] {
    return resolution.tokenEnvReaders.flatMap(({ variable, reader }) => {
      const key = resolution.credentials[variable];
      return key ? [{ battery: reader, variable, key }] : [];
    });
  }

  /**
   * The batteries bundled with the pinned OpenAPPA checkout. A helper the
   * platform answers itself uses this host's setup and credential requirements.
   */
  async bundledBatteries(): Promise<NativeBatteryPackage[]> {
    const native = await loadNative();
    this.bundled ??= native
      .listBundledOpenappaBatteries()
      .then((batteries) =>
        batteries.map((battery) => {
          // SPDX-SnippetBegin
          // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
          // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
          if (battery.name === WORKSPACE_BATTERY && battery.multiUser) {
            return {
              ...battery,
              setup: WORKSPACE_SETUP,
              multiUser: { ...battery.multiUser, setup: WORKSPACE_SETUP },
            };
          }
          // SPDX-SnippetEnd
          if (
            archestraAudience.servesBattery({
              batteryName: battery.name,
              packageHash: null,
            })
          )
            return { ...battery, credentials: [], setup: undefined };
          return battery;
        }),
      )
      .catch((error) => {
        this.bundled = null;
        throw error;
      });
    return this.bundled;
  }

  /** Validate uploaded bytes natively and remember the result under their hash. */
  async inspectFiles(params: {
    contentHash: string;
    files: BatteryPackageFile[];
  }): Promise<NativeBatteryPackage> {
    const native = await loadNative();
    const inspected = await native.inspectOpenappaBattery(params.files);
    this.inspected.set(params.contentHash, inspected);
    return inspected;
  }

  private async resolveSpelling(params: {
    organizationId: string;
    name: string;
    source: BatterySource;
    packageHash: string | null;
    repositoryBatteries?: RepositoryBatteries;
  }): Promise<NativeBatteryPackage | null> {
    const { organizationId, name, source, packageHash } = params;
    if (source === "bundled")
      return (
        (await this.bundledBatteries()).find(
          (battery) => battery.name === name,
        ) ?? null
      );
    if (packageHash === null) return null;
    if (source === "repository") {
      const battery = params.repositoryBatteries?.get(packageHash);
      return battery?.name === name ? battery : null;
    }
    // Bytes under a hash never change, so an inspected package is reusable; the
    // files column is only read when nothing inspected them yet.
    const cached = this.inspected.get(packageHash);
    if (cached)
      return cached.name === name &&
        (await OpenAppaBatteryPackageModel.existsByHash({
          organizationId,
          contentHash: packageHash,
        }))
        ? cached
        : null;
    const stored = await OpenAppaBatteryPackageModel.findByHash({
      organizationId,
      contentHash: packageHash,
    });
    if (!stored) return null;
    const inspected = await this.inspectStored({
      organizationId,
      contentHash: packageHash,
      files: stored.files,
    });
    // The bytes a hash names must carry the battery the entry names; a package
    // renamed in its manifest answers its own spelling, never another's.
    return inspected?.name === name ? inspected : null;
  }

  private async inspectStored(params: {
    organizationId: string;
    contentHash: string;
    files: BatteryPackageFile[];
  }): Promise<NativeBatteryPackage | null> {
    const cached = this.inspected.get(params.contentHash);
    if (cached) return cached;
    try {
      return await this.inspectFiles(params);
    } catch (error) {
      logger.warn(
        {
          organizationId: params.organizationId,
          contentHash: params.contentHash,
          error,
        },
        "OpenAPPA stored battery package no longer validates; ignoring it",
      );
      return null;
    }
  }
}

export const openappaDeclarations = new OpenAppaDeclarations();

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// Both setup views describe the native Directory connection. The package's
// default instructions are for the single-user Claude connector.
const WORKSPACE_SETUP = [
  `In MCP Registry, add Google Drive (${GOOGLE_DRIVE_MCP_URL}) with your organization's Google OAuth client for AI agents. Sync all 18 tools. In Guardrails → Batteries, attach Google Workspace to that server.`,
  "Enable the Admin SDK API. Give a dedicated service account domain-wide delegation for admin.directory.user.readonly and admin.directory.group.member.readonly only. Do not grant it Drive access.",
  "Add two top-level strings to the service account key JSON: subject (a Directory admin's primary email) and customer_id (the Workspace customer ID). In Settings → Credentials, save it as an organization secret with a name of your choice.",
  `In Batteries → Google Workspace → Credentials, bind ${WORKSPACE_DIRECTORY} to that secret.`,
  "In Guardrails → Policy, leave self unset under [policy.audience]. If you added a [[policy.authority]] with permits.audience_missing, add google-workspace to its except_tags.",
  "Each member connects their own Drive in MCP Registry with their primary work email and personal scope. A member who connected before this setup must uninstall that connection and connect again. In private sessions, agents can read Drive, and can write where Guardrails allows after it checks who can see the file or folder.",
].join("\n");
// SPDX-SnippetEnd

function helpersUrl(): string {
  return `http://127.0.0.1:${config.api.port}${OPENAPPA_HELPERS_PREFIX}`;
}

/** The endpoint a battery's `command` helpers are served under, by owning row. */
export function helperUrlBase(installId: string): string {
  return `${helpersUrl()}/${installId}`;
}

/** The battery an entry that resolves to nothing composes as, under its own name. */
const STUB_POLICY = "[policy]\nversion = 2\n";

/** The variable a composed policy names for the bridge bearer; its value is per process. */
const OPENAPPA_BRIDGE_TOKEN_ENV = "APPA_ARCHESTRA_BRIDGE_TOKEN";

/** Where the addon's `builtin = "archestra"` annotator posts; read by `openappa-rs`. */
const OPENAPPA_ARCHESTRA_ANNOTATOR_URL_ENV = "APPA_ARCHESTRA_ANNOTATOR_URL";
const OPENAPPA_MAX_BODY_BYTES_ENV = "APPA_ARCHESTRA_MAX_BODY_BYTES";

/**
 * The owner a document being checked names for its helpers. No install row has
 * this id, so a composition made only to be checked cannot be consulted.
 */
const CHECKED_HELPER_OWNER = "checked";

const BUNDLED_SPELLING = /^batteries\/([a-z0-9][a-z0-9-]*)\/appa\.toml$/;
const UPLOADED_SPELLING =
  /^batteries\/([a-z0-9][a-z0-9-]*)@sha256-([0-9a-f]{64})\/appa\.toml$/;

/** What a spelling says about the battery it names. */
type EntrySpelling = {
  name: string;
  source: BatterySource;
  packageHash: string | null;
};

/** Which of the two admitted spellings an entry is, or nothing when it is neither. */
function classify(entry: string): EntrySpelling | null {
  const bundled = BUNDLED_SPELLING.exec(entry);
  if (bundled)
    return { name: bundled[1], source: "bundled", packageHash: null };
  const uploaded = UPLOADED_SPELLING.exec(entry);
  if (uploaded)
    return { name: uploaded[1], source: "upload", packageHash: uploaded[2] };
  return null;
}

/**
 * The servers a repository battery governs without an alias: a tool's native
 * name starts with its server's prefix, so a namespace the root binds to no
 * server is the prefix itself.
 */
function ownServerAliases(
  entries: readonly EntryResolution[],
  bound: readonly AliasDeclaration[],
): AliasDeclaration[] {
  const named = new Set(bound.map((alias) => alias.namespace));
  return entries
    .filter((entry) => entry.source === "repository")
    .flatMap((entry) =>
      (entry.battery?.namespaces ?? [])
        .filter((namespace) => !named.has(namespace))
        .map((namespace) => ({
          namespace,
          servers: [namespace],
          line: entry.line,
        })),
    );
}

/** What identifies a grant across revisions: the battery and the variable, not the key. */
export function grantKey(grant: Pick<Grant, "battery" | "variable">): string {
  return JSON.stringify([grant.battery, grant.variable]);
}

const loadNative = () => import("@archestra/openappa-rs");

/** `the enforced tool "a"`, or `untagged tools "a", "b"`. */
function toolList(qualifier: string, tools: string[]): string {
  const names = tools.map((tool) => JSON.stringify(tool)).join(", ");
  return `${qualifier} ${tools.length === 1 ? "tool" : "tools"} ${names}`;
}

const RESOLVE_CONCURRENCY = 4;
