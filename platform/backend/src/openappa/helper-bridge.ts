import type { BatteryExternal } from "@archestra/openappa-rs";
import { parseFullToolName } from "@archestra/shared";
import { z } from "zod";
import config from "@/config";
import { codeSandboxManager } from "@/k8s/code-sandbox/manager";
import { withDeadline } from "@/k8s/mcp-server-runtime";
import logger from "@/logging";
import MemberModel from "@/models/member";
import OpenAppaBatteryInstallModel from "@/models/openappa-battery-install";
import OpenAppaEffectivePolicyModel from "@/models/openappa-effective-policy";
import OrganizationModel from "@/models/organization";
import ToolModel from "@/models/tool";
import {
  type HelperCohort,
  observeOpenappaHelperConsult,
  observeOpenappaHelperSlotWait,
} from "@/observability/metrics/openappa";
import { sandboxRuntimeService } from "@/sandbox-runtime/sandbox-runtime-service";
import type { EnvironmentTarget } from "@/sandbox-runtime/types";
import { resolveCredentialValue } from "@/services/credentials";
import { skillRootPath } from "@/skills-sandbox/runtime-image";
import { shellQuote } from "@/utils/shell-quote";
import { archestraAudience } from "./archestra-audience";
import { deployedFromRow } from "./battery-target";
import { boundGithubApiUrl } from "./bound-github-api-url";
import { servedHelperSource } from "./composition-view";
import { openappaDeclarations } from "./declarations";
import { draftHelperSource } from "./draft-helper-sources";
import { bundledGithubContextNoop } from "./github-context-noop";
import { HelperSlots } from "./helper-slots";
import {
  type PersonalCredential,
  personalCredential,
  type RefreshGrant,
} from "./personal-credential";

/**
 * The last line a helper wrote to stderr, safe as a header value. Untrusted:
 * passed through to the runtime's consult record, never parsed or acted on.
 */
export type HelperDiagnostics = string & {
  readonly __brand: "HelperDiagnostics";
};

export type HelperConsultOutcome =
  | {
      kind: "answered";
      answer: Record<string, unknown>;
      diagnostics?: HelperDiagnostics;
    }
  | { kind: "not_found" }
  | {
      kind: "failed";
      cause: HelperFailureCause;
      reason: string;
      exitStatus?: number;
      diagnostics?: HelperDiagnostics;
    }
  | { kind: "timed_out"; diagnostics?: HelperDiagnostics }
  | { kind: "busy" };

/**
 * Why a consult failed, which decides whether the same consult can pass on a
 * retry.
 */
export type HelperFailureCause =
  /** A credential the helper needs is unbound or has no organization value. */
  | "credential"
  /** The secret store failed while resolving a credential's value. */
  | "credential_unresolvable"
  | "sandbox_unavailable"
  | "helper_exited"
  | "helper_unparsable"
  /** The consult is not one the platform's audience source serves. */
  | "audience_unsupported"
  /** The audience selector or member names nothing exactly. */
  | "audience_refused";

/** What a consult learned on its way, for its metrics. */
type ConsultProbe = { cohort: HelperCohort; skipped: boolean };

type HelperRequest = {
  installId: string;
  externalName: string;
  request: string;
  /** The address of the member the session acts for, sent only to a helper that acts for one. */
  principal?: string;
  /** Renews the member's expired grant before a helper uses it. */
  refreshGrant?: RefreshGrant;
};

/**
 * Runs a battery's helper script for one consult: the install named in the
 * URL supplies the organization, the credential bindings and the battery whose
 * files are mounted read-only into a fresh sandbox. The consult envelope goes in
 * on stdin, its credentials as secret environment variables, and the helper's stdout comes
 * back as the answer, with the last line of its stderr as diagnostics. Nothing
 * about the run is persisted here.
 */
class OpenAppaHelperBridge {
  private readonly slots = new HelperSlots(helperConsultCap);

  async consult(params: HelperRequest): Promise<HelperConsultOutcome> {
    const startedAt = Date.now();
    const context = {
      installId: params.installId,
      externalName: params.externalName,
    };
    // Filled in as the consult runs, and read once when it settles.
    const probe: ConsultProbe = { cohort: "unknown", skipped: false };
    const work = this.run(params, startedAt + HELPER_DEADLINE_MS, probe);
    let outcome: HelperConsultOutcome;
    try {
      outcome = await withDeadline(
        work,
        HELPER_DEADLINE_MS,
        () => new HelperDeadlineError(),
      );
    } catch (error) {
      if (!(error instanceof HelperDeadlineError)) {
        observeOpenappaHelperConsult({
          cohort: probe.cohort,
          outcome: { kind: "error" },
          skipped: false,
          seconds: (Date.now() - startedAt) / 1000,
        });
        throw error;
      }
      work.then(
        (late) =>
          logger.info(
            { ...context, outcome: late.kind },
            "OpenAPPA battery helper settled after its deadline",
          ),
        (late) =>
          logger.warn(
            { ...context, error: late },
            "OpenAPPA battery helper failed after its deadline",
          ),
      );
      outcome = { kind: "timed_out" };
    }
    observeOpenappaHelperConsult({
      cohort: probe.cohort,
      outcome,
      skipped: probe.skipped,
      seconds: (Date.now() - startedAt) / 1000,
    });
    logger.info(
      {
        ...context,
        outcome: outcome.kind,
        ...(outcome.kind === "failed" && {
          reason: outcome.reason,
          exitStatus: outcome.exitStatus,
          diagnostics: outcome.diagnostics,
        }),
        ...(outcome.kind === "timed_out" && {
          diagnostics: outcome.diagnostics,
        }),
        durationMs: Date.now() - startedAt,
      },
      "OpenAPPA battery helper consulted",
    );
    return outcome;
  }

  private async run(
    params: HelperRequest,
    deadline: number,
    probe: ConsultProbe,
  ): Promise<HelperConsultOutcome> {
    const install = await this.helperSource(params.installId);
    if (!install) return { kind: "not_found" };
    const battery = await openappaDeclarations.resolveInstalled({
      organizationId: install.organizationId,
      name: install.batteryName,
      packageHash: install.packageHash,
    });
    // The row records the target the composition deployed, whose helpers it serves.
    const deployed = battery && deployedFromRow(battery, install.target);
    const matches =
      deployed?.externals.filter(
        (candidate) => candidate.name === params.externalName,
      ) ?? [];
    const kind = consultKind(params.request);
    const external =
      matches.length === 1
        ? matches[0]
        : matches.find((candidate) => candidate.kind === sectionForKind(kind));
    if (!battery || !deployed || !external) return { kind: "not_found" };
    const bundledGithubContext =
      install.batteryName === "github" &&
      install.packageHash === null &&
      external.kind === "context" &&
      external.name === "github";
    probe.cohort = bundledGithubContext ? "github_context" : "other";
    if (
      archestraAudience.serves({
        batteryName: install.batteryName,
        packageHash: install.packageHash,
        externalName: external.name,
      })
    ) {
      probe.cohort = "audience";
      return archestraAudience.consult({
        organizationId: install.organizationId,
        request: params.request,
      });
    }

    const person = await this.resolvePerson({ params, install, external });
    if ("outcome" in person) return person.outcome;
    // A helper gets the variables its own binding names.
    const resolved = await Promise.all(
      external.tokenEnv.map((credential) =>
        this.resolveCredential({ install, credential }),
      ),
    );
    const secretEnv: Array<{ name: string; value: string }> = [
      ...person.secretEnv,
    ];
    for (const entry of resolved) {
      if ("failure" in entry) {
        // One the battery works without is left out while it has no value. A
        // store that did not answer may still hold one.
        if (
          entry.failure !== "unresolvable" &&
          deployed.optionalCredentials.includes(entry.credential)
        )
          continue;
        return {
          kind: "failed",
          cause:
            entry.failure === "unresolvable"
              ? "credential_unresolvable"
              : "credential",
          reason: `credential ${entry.credential} ${CREDENTIAL_FAILURES[entry.failure]}`,
        };
      }
      secretEnv.push({ name: entry.credential, value: entry.value });
    }

    if (bundledGithubContext && bundledGithubContextNoop(params.request)) {
      probe.skipped = true;
      return { kind: "answered", answer: { version: 1, answer: null } };
    }

    const githubApiUrl = await boundGithubApiUrl({
      organizationId: install.organizationId,
      credentialKeys: deployed.credentials.flatMap(
        (credential) => install.credentialBindings[credential] ?? [],
      ),
    });
    const environment = await this.organizationEngine(install.organizationId);
    const cwd = skillRootPath(battery.name);
    // Only sandbox execution consumes this share. In-process audience reads,
    // missing helpers and credential validation do not occupy sandbox workers.
    // A consult over the cap waits for a slot as long as its execution budget
    // still ends before the deadline. The wait comes out of the margin kept for
    // container start-up, which beats turning the consult away outright.
    const waitUntil = deadline - HELPER_EXEC_TIMEOUT_SECONDS * 1000;
    const waitStarted = performance.now();
    const granted = await this.slots.acquire(waitUntil);
    observeOpenappaHelperSlotWait((performance.now() - waitStarted) / 1000);
    if (!granted) return { kind: "busy" };
    try {
      let executed: Awaited<
        ReturnType<typeof sandboxRuntimeService.runCommand>
      >;
      try {
        await sandboxRuntimeService.attach(CONSUMER_ID);
        executed = await sandboxRuntimeService.runCommand({
          // Helpers are short-lived; lazy imports (Python 3.15+, ignored before)
          // skip loading modules a consult never touches. The helper reads its
          // budget as an OpenAPPA command external reads it from the runtime.
          // The person's address is no secret: the sandbox would mask it in an
          // answer that names them.
          command: `${CONSULT_TIMEOUT_VARIABLE}=${HELPER_EXEC_TIMEOUT_SECONDS * 1000} PYTHON_LAZY_IMPORTS=all ${githubApiUrl ? `GITHUB_API_URL=${shellQuote(githubApiUrl)} ` : ""}${person.principal ? `${PRINCIPAL_VARIABLE}=${shellQuote(person.principal)} ` : ""}${external.command.map(shellQuote).join(" ")}`,
          cwd,
          timeoutSeconds: HELPER_EXEC_TIMEOUT_SECONDS,
          replayEntries: [
            {
              kind: "skill_mount",
              skillMount: {
                skillName: battery.name,
                files: battery.files.map((file) => ({
                  skillName: battery.name,
                  path: file.path,
                  encoding: "utf8",
                  content: file.text,
                })),
              },
            },
          ],
          secretEnv,
          environment,
          stdin: params.request,
          outputBytesLimit: config.skillsSandbox.outputBytesLimit,
          fileSizeLimitBytes: config.skillsSandbox.artifactBytesLimit,
          cpuSeconds: config.skillsSandbox.cpuLimit,
          memoryBytes: config.skillsSandbox.memoryLimit,
        });
      } catch (error) {
        logger.warn(
          { installId: install.id, externalName: external.name, error },
          "OpenAPPA battery helper could not run",
        );
        return {
          kind: "failed",
          cause: "sandbox_unavailable",
          reason: "the helper sandbox is unavailable",
        };
      }
      const diagnostics = helperDiagnostics(executed.stderr);
      if (executed.timedOut) return { kind: "timed_out", diagnostics };
      // The shared key alone was not enough, so the person's own connection,
      // which is known to be broken, is what they can repair.
      if (executed.exitCode !== 0 && person.ownKeyFailure) {
        logger.warn(
          {
            installId: install.id,
            externalName: external.name,
            exitStatus: executed.exitCode,
            diagnostics,
          },
          "OpenAPPA battery helper failed on the shared key alone",
        );
        return { ...person.ownKeyFailure, diagnostics };
      }
      if (executed.exitCode !== 0)
        return {
          kind: "failed",
          cause: "helper_exited",
          reason: `the helper exited with status ${executed.exitCode}`,
          exitStatus: executed.exitCode,
          diagnostics,
        };
      const answer = parseJsonObject(executed.stdout);
      return answer
        ? { kind: "answered", answer, diagnostics }
        : {
            kind: "failed",
            cause: "helper_unparsable",
            reason: "the helper did not print a JSON object",
            diagnostics,
          };
    } finally {
      // A timed-out consult still holds its share until the underlying run ends.
      this.slots.release();
    }
  }

  /**
   * The install a helper URL names, as the composition the runtime enforces
   * deployed it. While a refusal holds, the install rows already describe
   * the refused plan, so the enforced composition's record answers: its
   * package, target and credential keys, even for a row the refused plan
   * deleted. Otherwise the row answers, and a deleted row takes its helper
   * endpoint with it. A draft replay's battery has no row; the source it
   * registered answers while that replay runs.
   */
  private async helperSource(installId: string): Promise<{
    id: string;
    organizationId: string;
    batteryName: string;
    packageHash: string | null;
    target: "multi-user" | null;
    credentialBindings: Record<string, string>;
    /** Unset where the install's rows name its servers. */
    catalogIds?: string[];
  } | null> {
    const draft = draftHelperSource(installId);
    if (draft) return draft;
    const row = await OpenAppaBatteryInstallModel.findById(installId);
    const stored = row
      ? await OpenAppaEffectivePolicyModel.findServed(row.organizationId)
      : await OpenAppaEffectivePolicyModel.findServingInstall(installId);
    const served = stored ? servedHelperSource(stored, installId) : null;
    if (served) return served;
    return row
      ? {
          id: row.id,
          organizationId: row.organizationId,
          batteryName: row.batteryName,
          packageHash: row.packageHash,
          target: row.target,
          credentialBindings: row.credentialBindings,
        }
      : null;
  }

  /**
   * Who a helper acts for and their own key, when its binding asks for either.
   * A person the host does not know is told so by the runtime and the helper
   * does not run. The same goes for a person whose own key is missing, expired
   * or unreadable, unless the binding names a shared key that serves such
   * people and it has a value. `ownKeyFailure` then says what is wrong with
   * their connection, in case the shared key is not enough for the helper. A
   * person without a connection has none to repair.
   */
  private async resolvePerson(input: {
    params: HelperRequest;
    install: {
      id: string;
      organizationId: string;
      batteryName: string;
      credentialBindings: Record<string, string>;
      catalogIds?: string[];
    };
    external: BatteryExternal;
  }): Promise<
    | {
        principal: string | null;
        secretEnv: Array<{ name: string; value: string }>;
        ownKeyFailure?: OwnKeyFailure;
      }
    | { outcome: HelperConsultOutcome }
  > {
    const { params, install, external } = input;
    if (!external.principal) return { principal: null, secretEnv: [] };
    const { principal } = params;
    const refuse = (reason: unknown) => ({
      outcome: {
        kind: "answered" as const,
        answer: { version: 1, refusal: { principal: reason } },
      },
    });
    if (!principal) return refuse("unknown");
    const [variable, ...others] = external.principalTokenEnv;
    if (!variable) return { principal, secretEnv: [] };
    const failed = (cause: HelperFailureCause, reason: string) => ({
      outcome: { kind: "failed" as const, cause, reason },
    });
    // A connection holds one key.
    if (others.length > 0)
      return failed(
        "credential",
        "the helper asks each person for more than one credential",
      );
    const { organizationId } = install;
    const [member, server] = await Promise.all([
      MemberModel.findByIdOrEmail(principal, organizationId),
      this.consultedServer({ install, request: params.request }),
    ]);
    if (member?.email !== principal) return refuse("unknown");
    // Whether they have a key of their own is unknown, so no shared key stands in.
    if (server.kind === "unknown")
      return failed(
        "credential",
        "no single MCP server of the battery serves this call, so no connection is each person's own",
      );
    const fallback = external.principalTokenFallback;
    const shared = fallback
      ? () => this.resolveCredential({ install, credential: fallback })
      : null;
    const unresolvable = () =>
      failed(
        "credential_unresolvable",
        `credential ${fallback} ${CREDENTIAL_FAILURES.unresolvable}`,
      );
    /** The shared key alone, or what stops the helper where it cannot serve. */
    const sharedKeyOr = async (
      otherwise: () => { outcome: HelperConsultOutcome },
    ) => {
      const key = await shared?.();
      if (key && !("failure" in key)) return { principal, secretEnv: [] };
      return key?.failure === "unresolvable" ? unresolvable() : otherwise();
    };
    if (server.kind === "any")
      return sharedKeyOr(() =>
        failed(
          "credential",
          `the battery is attached to several MCP servers, and only a shared key${fallback ? ` (${fallback})` : ""} can answer a question that names no tool`,
        ),
      );
    /** The shared key alone, for a person whose own connection is broken. */
    const sharedKeyFor = async (ownKeyFailure: { outcome: OwnKeyFailure }) => {
      const served = await sharedKeyOr(() => ownKeyFailure);
      return "outcome" in served
        ? served
        : { ...served, ownKeyFailure: ownKeyFailure.outcome };
    };
    const reading = personalCredential({
      organizationId,
      catalogId: server.catalogId,
      userId: member.id,
      refreshGrant: params.refreshGrant,
    });
    /**
     * Their own key, awaited only for a while where the shared key has a value.
     * A renewal that outlasts the wait goes on, so that the new grant is stored.
     */
    const ownKey = async () => {
      if (!shared) return reading;
      try {
        return await withDeadline(
          reading,
          OWN_KEY_WAIT_MS,
          () => new HelperDeadlineError("the wait for the person's key ended"),
        );
      } catch (error) {
        if (
          error instanceof HelperDeadlineError &&
          "failure" in (await shared())
        )
          return reading;
        throw error;
      }
    };
    let own: PersonalCredential;
    try {
      own = await ownKey();
    } catch (error) {
      logger.warn(
        { err: error, installId: install.id, variable },
        "OpenAPPA battery could not read a member's own credential",
      );
      return sharedKeyOr(() =>
        failed(
          "credential_unresolvable",
          `the person's own ${variable} could not be read`,
        ),
      );
    }
    switch (own.kind) {
      case "key":
        return { principal, secretEnv: [{ name: variable, value: own.key }] };
      case "not_connected":
        return sharedKeyOr(() => refuse({ credential_missing: variable }));
      case "expired":
        return sharedKeyFor(refuse({ credential_missing: variable }));
      case "unusable": {
        const { reason } = own;
        logger.warn(
          { installId: install.id, variable, reason },
          "OpenAPPA battery cannot use a member's own connection",
        );
        return sharedKeyFor(failed("credential", reason));
      }
    }
  }

  /**
   * The MCP server whose connection a consult reads a person's key from. A
   * battery on one server always uses that one. On several, a consult about a
   * tool call, or about the result of one, uses the server that carries the
   * tool. A consult about no call, such as who is in an audience, names none
   * of them: `any`. So does a consult of a sanitizer, an authority or a context
   * provider about a tool that none of them carries.
   */
  private async consultedServer(params: {
    install: {
      id: string;
      organizationId: string;
      batteryName: string;
      catalogIds?: string[];
    };
    request: string;
  }): Promise<ConsultedServer> {
    const [catalogId, ...others] = await this.governedCatalogs(params.install);
    if (!catalogId) return { kind: "unknown" };
    if (others.length === 0) return { kind: "server", catalogId };
    const prefix = consultToolPrefix(params.request);
    if (prefix === null) return { kind: "any" };
    const tools = await ToolModel.getToolNamesByCatalogIds([
      catalogId,
      ...others,
    ]);
    const [carrier, ...rivals] = new Set(
      tools
        .filter((tool) => parseFullToolName(tool.name).serverName === prefix)
        .map((tool) => tool.catalogId),
    );
    if (carrier && rivals.length === 0)
      return { kind: "server", catalogId: carrier };
    // A check is asked only about calls that a rule routes to it. Every other
    // helper is also asked about the tools of other servers, and no connection
    // to one of the battery's servers is the person's own for those.
    return !carrier && consultKind(params.request) !== "annotation"
      ? { kind: "any" }
      : { kind: "unknown" };
  }

  /**
   * The MCP servers the battery is attached to. A draft and the record of an
   * enforced composition say it themselves. The rows answer otherwise; while a
   * refusal holds they describe the refused plan, so rows without the enforced
   * one name no server.
   */
  private async governedCatalogs(install: {
    id: string;
    organizationId: string;
    batteryName: string;
    catalogIds?: string[];
  }): Promise<string[]> {
    if (install.catalogIds) return install.catalogIds;
    const rows = (
      await OpenAppaBatteryInstallModel.list(install.organizationId)
    ).filter((row) => row.batteryName === install.batteryName);
    if (!rows.some((row) => row.id === install.id)) return [];
    return rows.flatMap((row) => (row.catalogId ? [row.catalogId] : []));
  }

  private async resolveCredential(params: {
    install: {
      id: string;
      organizationId: string;
      credentialBindings: Record<string, string>;
    };
    credential: string;
  }): Promise<ResolvedCredential> {
    const { install, credential } = params;
    const key = install.credentialBindings[credential];
    if (!key) return { credential, failure: "unbound" };
    let value: string | null;
    try {
      value = await resolveCredentialValue({
        organizationId: install.organizationId,
        credentialId: key,
        scope: "organization",
      });
    } catch (error) {
      logger.warn(
        { err: error, installId: install.id, credential },
        "OpenAPPA battery credential could not be resolved",
      );
      return { credential, failure: "unresolvable" };
    }
    return value === null
      ? { credential, failure: "no_organization_value" }
      : { credential, value };
  }

  /** The target the organization's own sandbox runs use, with its egress policy. */
  private async organizationEngine(
    organizationId: string,
  ): Promise<EnvironmentTarget | undefined> {
    const organization =
      await OrganizationModel.getDefaultEngineTarget(organizationId);
    if (!organization) return undefined;
    return codeSandboxManager.organizationDefaultTarget(organization);
  }
}

export const openappaHelperBridge = new OpenAppaHelperBridge();

type OwnKeyFailure = Extract<
  HelperConsultOutcome,
  { kind: "answered" | "failed" }
>;

type ConsultedServer =
  | { kind: "server"; catalogId: string }
  | { kind: "any" }
  | { kind: "unknown" };

type ResolvedCredential =
  | { credential: string; value: string }
  | { credential: string; failure: CredentialFailure };

type CredentialFailure = "unbound" | "no_organization_value" | "unresolvable";

const CREDENTIAL_FAILURES: Record<CredentialFailure, string> = {
  unbound: "is unbound",
  no_organization_value: "has no organization value",
  unresolvable: "could not be resolved",
};

const CONSUMER_ID = "openappa-helper-bridge";
/**
 * The helper's own execution budget inside the container. A check can ask its
 * provider several things, one after another.
 */
const HELPER_EXEC_TIMEOUT_SECONDS = 10;
/**
 * How long a consult that a shared key can answer waits for the person's own
 * key. Renewing their grant can take longer than the whole consult may.
 */
const OWN_KEY_WAIT_MS = 3000;
/** Names the person to a helper, as the runtime names them to a command external. */
const PRINCIPAL_VARIABLE = "APPA_PRINCIPAL";
/** Where an OpenAPPA command external reads the milliseconds it has to answer. */
const CONSULT_TIMEOUT_VARIABLE = "APPA_CONSULT_TIMEOUT_MS";
/**
 * Wall-clock budget for one helper consult, container materialization
 * included: the execution budget plus a margin, kept under the runtime's own
 * consult timeout so a slow helper surfaces here as a timeout instead of as a
 * silent NoAnswer upstream.
 */
const HELPER_DEADLINE_MS = HELPER_EXEC_TIMEOUT_SECONDS * 1000 + 1000;

function consultKind(request: string): string | undefined {
  const kind = parseJsonObject(request)?.kind;
  return typeof kind === "string" ? kind : undefined;
}

/** The server prefix of the MCP tool call a consult is about, or null when it is about none. */
function consultToolPrefix(request: string): string | null {
  const parsed = ConsultedCallSchema.safeParse(parseJsonObject(request));
  if (!parsed.success) return null;
  const { artifact } = parsed.data;
  const name = "args" in artifact ? artifact.args.name : artifact.tool;
  return /^mcp\/([^/]+)\/./.exec(name)?.[1] ?? null;
}

/**
 * Where a consult names the tool. A check of a call is sent the call. A
 * sanitizer of a call or of its result, an authority and a context provider
 * are sent the name of the tool beside what they judge.
 */
const ConsultedCallSchema = z.object({
  artifact: z.union([
    z.object({ args: z.object({ name: z.string() }) }),
    z.object({ tool: z.string() }),
  ]),
});

function sectionForKind(kind: string | undefined): string | undefined {
  switch (kind) {
    case "annotation":
      return "annotators";
    case "authority":
      return "authorities";
    case "sanitizer":
      return "sanitizers";
    case "audience":
      return "audience";
    case "context":
      return "context";
    default:
      return undefined;
  }
}

function helperConsultCap(): number {
  return Math.max(1, Math.floor(config.codeRuntime.maxConcurrent / 2));
}

class HelperDeadlineError extends Error {}

/** The runtime keeps at most 8 KiB of diagnostics. */
const DIAGNOSTICS_LIMIT = 8 * 1024;
/** What Node accepts in a header value: tab, printable ASCII, latin1. */
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]+$/;

/**
 * The last non-empty line of the helper's stderr tail, or none when that line
 * is not a valid header value or does not fit whole in the tail.
 */
function helperDiagnostics(stderr: string): HelperDiagnostics | undefined {
  const cut = stderr.length > DIAGNOSTICS_LIMIT;
  const lines = stderr.slice(-DIAGNOSTICS_LIMIT).split("\n");
  // A cut tail begins mid-line: its first line may be the end of a longer one.
  const whole = cut ? lines.slice(1) : lines;
  const last = whole
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .at(-1);
  return last !== undefined && HEADER_VALUE.test(last)
    ? (last as HelperDiagnostics)
    : undefined;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
