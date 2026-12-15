"use client";

import { useCallback, useMemo } from "react";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  type PolicyEnvironment,
  useGuardrailsEnvironmentPolicyFiles,
  useGuardrailsPolicyEnvironments,
} from "@/lib/guardrails-policy.query";
import { usePathname, useSearchParams } from "@/lib/navigation";
import { usePolicyDeclarations } from "@/lib/openappa-batteries.query";
import {
  useAppaGithubSync,
  useServerRulesAccess,
} from "@/lib/openappa-github-sync.query";
import { validationEntry, validationPathOf } from "@/lib/openappa-policy-views";
import { appaGitHost } from "./appa-git-host";
import { batteryDisplayName } from "./battery-display-name";
import { BATTERY_STATUS } from "./battery-status";
import { compositionNotice, enforcedStatus } from "./composition-view";
import {
  githubPolicyFileUrl,
  githubRepositoryFileUrl,
  useManagedValidationsLink,
} from "./github-managed-policy-notice";
import { POLICY_FILE_KIND } from "./policy-file-kind";
import {
  ENVIRONMENT_RULES_ENTRY,
  environmentRulesPath,
  type PolicyFile,
} from "./policy-files";
import { useValidationSuite } from "./validation-context";
import {
  BUILT_IN_VALIDATION_ENVIRONMENT,
  validationEnvironment,
  validationFileStates,
  validationName,
} from "./validation-run-history";

export type PolicyWorkspace = ReturnType<typeof usePolicyWorkspace>;

/**
 * The Policy page's files and which one is open. The files are the selected
 * environment's: for the built-in one the policy itself with everything it
 * includes, which every other environment follows; for another, its own
 * rules, the files those include from its own folder, and its own
 * validations, and nothing of the policy. The URL holds
 * the open file, a focused line, the view and the environment; opening a
 * file writes it with `history.pushState`, so the switch is immediate and
 * the back button walks the files visited.
 */
export function usePolicyWorkspace() {
  const sync = useAppaGithubSync();
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const { data: canUpdate } = useHasPermissions({
    guardrailsPolicy: ["update"],
  });

  // A reader with no Guardrails permission sees their MCP servers' rules
  // files and nothing else of the policy.
  const serverRules = useServerRulesAccess();
  const scoped = serverRules.scoped === true;
  const declarations = usePolicyDeclarations(serverRules.scoped === false);
  // The page opens on the built-in environment, unless the URL names another
  // the reader may open.
  const environments = useGuardrailsPolicyEnvironments();
  const environmentParam = searchParams.get("environment");
  const builtIn =
    environments.data?.find((candidate) => candidate.isDefault) ?? null;
  const environment =
    environments.data?.find((candidate) => candidate.id === environmentParam) ??
    builtIn;
  // What the URL carries for it: nothing for the built-in one. A link's
  // choice is kept as it came until the environments are read.
  const environmentQuery = environments.data
    ? environment && !environment.isDefault
      ? environment.id
      : null
    : environmentParam;
  // Another environment's own files are all that is listed for it. Until the
  // environments are read, one the URL names is taken to be another.
  const ownFiles =
    !scoped &&
    (environments.data
      ? environment !== null && !environment.isDefault
      : environmentParam !== null);
  // The files another environment's own rules include from its folder.
  const ownerId = ownFiles ? (environment?.id ?? null) : null;
  const environmentFiles = useGuardrailsEnvironmentPolicyFiles(ownerId).data;
  // The environment whose validations are listed: every validation belongs
  // to one. Null until the URL's environment is known.
  const validationsOf = ownFiles
    ? (environment?.id ?? null)
    : BUILT_IN_VALIDATION_ENVIRONMENT;

  // The selected environment's validations: files like any other.
  const suite = useValidationSuite();
  const validationsLink = useManagedValidationsLink(
    suite?.collection.activeDirectory ?? "",
  );
  const validationFiles = useMemo<PolicyFile[]>(() => {
    if (!suite || scoped || validationsOf === null) return [];
    const states = validationFileStates(suite.files, suite.history.data ?? []);
    return suite.files.flatMap((file): PolicyFile[] => {
      // A file the collection places in no environment is listed with the
      // built-in environment's, where the policy's own files are.
      const own =
        validationEnvironment(file.path, suite.collection.runsIn)
          ?.environment ?? BUILT_IN_VALIDATION_ENVIRONMENT;
      if (own !== validationsOf) return [];
      return [
        {
          key: validationEntry(file.path),
          entry: validationEntry(file.path),
          path: file.path,
          name: baseName(file.path),
          kind: "validation",
          label: file.path,
          validation: {
            status: states.get(file.path)?.status ?? "not_run",
            title: validationName(file),
          },
          disabled: false,
        },
      ];
    });
  }, [suite, scoped, validationsOf]);

  const activeEntry = searchParams.get("entry");
  const lineParam = Number(searchParams.get("line"));
  const focusLine =
    Number.isSafeInteger(lineParam) && lineParam > 0 ? lineParam : undefined;
  const view: PolicyView =
    // Only once the reader is known to hold the Guardrails permission.
    searchParams.get("view") === "effective" && serverRules.scoped === false
      ? "effective"
      : "source";

  const rootPath = sync.data?.source?.path || "policy.toml";
  // The self-service folder's files are MCP servers' rules; any other file
  // the policy includes is the repository's own.
  const selfService = sync.data?.selfService;
  const serversFolder =
    selfService?.enabled && selfService.directory
      ? `${selfService.directory}/`
      : null;

  const files = useMemo<PolicyFile[]>(() => {
    if (scoped)
      return serverRules.files.map((file): PolicyFile => ({
        key: file.path,
        entry: file.path,
        path: file.path,
        name: baseName(file.path),
        kind: "repository",
        label: file.path,
        mcpServerRules: true,
        servers: file.servers,
        canEdit: file.canEdit,
        disabled: false,
      }));
    // Another environment's own rules, the files they include, then its
    // validations. A link names the environment before the environments are
    // read.
    if (ownFiles)
      return [
        environmentRulesFile(environments.data ? environment : null),
        ...(ownerId === null ? [] : (environmentFiles ?? [])).map(
          (file): PolicyFile => ({
            key: file.path,
            entry: file.path,
            path: file.path,
            name: baseName(file.path),
            kind: "repository",
            label: file.name,
            mcpServerRules: file.mcpServerRules,
            ownerEnvironmentId: ownerId ?? undefined,
            disabled: false,
          }),
        ),
        ...validationFiles,
      ];
    const data = declarations.data;
    const root: PolicyFile = {
      key: "root",
      entry: null,
      path: rootPath,
      name: baseName(rootPath),
      kind: "root",
      label: POLICY_FILE_KIND.root.label,
      disabled: false,
    };
    if (!data) return [root, ...validationFiles];
    return [
      root,
      ...data.batteries.map((battery): PolicyFile => {
        const status = enforcedStatus(data, battery);
        return {
          key: battery.entry,
          entry: battery.entry,
          path: battery.entry,
          name: baseName(battery.entry),
          kind: "battery",
          label: batteryDisplayName(battery.name),
          batteryName: battery.name,
          status,
          statusLabel: BATTERY_STATUS[status].label,
          severity: BATTERY_STATUS[status].severity,
          disabled: battery.status === "unavailable",
        };
      }),
      // The repository's files the policy folds in, in include order.
      ...data.repositoryFiles.map((file): PolicyFile => ({
        key: file.path,
        entry: file.path,
        path: file.path,
        name: baseName(file.path),
        kind: "repository",
        label: file.path,
        mcpServerRules: Boolean(
          serversFolder && file.path.startsWith(serversFolder),
        ),
        disabled: false,
      })),
      ...validationFiles,
    ];
  }, [
    declarations.data,
    rootPath,
    serversFolder,
    scoped,
    serverRules.files,
    validationFiles,
    ownFiles,
    environments.data,
    environment,
    ownerId,
    environmentFiles,
  ]);

  // A linked entry opens before its file is listed, and when the list fails
  // to load. Only a validation's does where the files are an environment's
  // own, or the entry is the one for "the environment's own rules": neither
  // is a file of the policy, so the first file listed opens instead.
  const linkedValidation = validationPathOf(activeEntry);
  const active: PolicyFile =
    files.find((file) => file.entry === activeEntry) ??
    (activeEntry &&
    (linkedValidation ||
      scoped ||
      !(ownFiles || activeEntry === ENVIRONMENT_RULES_ENTRY))
      ? {
          key: activeEntry,
          entry: activeEntry,
          path: linkedValidation ?? activeEntry,
          name: baseName(activeEntry),
          kind: linkedValidation ? "validation" : "repository",
          label: activeEntry,
          disabled: false,
        }
      : (files[0] ?? NO_FILE));

  const navigate = useCallback(
    (next: {
      entry: string | null;
      line?: number;
      view: PolicyView;
      /** Null for the built-in environment, which the URL leaves out. */
      environment: string | null;
    }) => {
      const params = new URLSearchParams();
      if (next.entry) params.set("entry", next.entry);
      if (next.line) params.set("line", String(next.line));
      if (next.view === "effective") params.set("view", "effective");
      if (next.environment) params.set("environment", next.environment);
      const query = params.toString();
      window.history.pushState(
        null,
        "",
        query ? `${pathname}?${query}` : pathname,
      );
    },
    [pathname],
  );
  const open = useCallback(
    (entry: string | null, line?: number) =>
      navigate({ entry, line, view: "source", environment: environmentQuery }),
    [navigate, environmentQuery],
  );
  const setView = useCallback(
    (next: PolicyView) =>
      navigate({
        entry: activeEntry,
        view: next,
        environment: environmentQuery,
      }),
    [navigate, activeEntry, environmentQuery],
  );
  // No file of one environment is another's: the choice opens the file the
  // chosen environment starts on.
  const builtInId = builtIn?.id ?? null;
  const setEnvironment = useCallback(
    (id: string) =>
      navigate({
        entry: null,
        view,
        environment: id === builtInId ? null : id,
      }),
    [navigate, view, builtInId],
  );

  const managed = declarations.data?.managedInGithub === true;
  return {
    /** Only the reader's MCP servers' rules files are theirs to see. */
    scoped,
    /** Whether the reader's access is known yet. */
    isPending: serverRules.scoped === null,
    files,
    active,
    focusLine,
    view,
    /**
     * Open a file by its entry; null opens the one the selected environment
     * starts on: the policy itself, or another environment's own rules.
     */
    open,
    setView,
    /** The environments the reader may open, as the API orders them; none until they are read. */
    environments: environments.data ?? NO_ENVIRONMENTS,
    /** The environment both views are read for; null until they are read. */
    environment,
    /** The built-in environment, whose policy every other follows; null until they are read. */
    builtIn,
    /** True while the environments are being read: which one to show is not known yet. */
    environmentsLoading: environments.isLoading,
    /** Read both views for another environment, by its id. */
    setEnvironment,
    /** The policy lives in a connected repository and changes there. */
    managed,
    /** "GitHub" or "GitLab". */
    gitLabel: appaGitHost(sync.data).label,
    /** The connected repository's policy file, to read. */
    repositoryUrl: managed ? githubPolicyFileUrl(sync.data, "blob") : null,
    /** Where the open file is changed in the repository; null for a battery. */
    editUrl:
      active.kind === "validation"
        ? suite?.github && validationsLink.href
          ? `${validationsLink.href}/${active.path}`
          : null
        : !managed
          ? null
          : active.kind === "root"
            ? githubPolicyFileUrl(sync.data, "edit")
            : active.kind === "repository" && active.entry
              ? githubRepositoryFileUrl(sync.data, active.entry, "edit")
              : null,
    /** The validations, once they are there to show; null for a reader of server rules. */
    validations: scoped ? null : suite,
    /**
     * The open file changes through the configuration agent in chat. An
     * environment's own rules do only for a reader who may change them.
     */
    canChangeInChat:
      !managed &&
      canUpdate === true &&
      (active.kind !== "environment" || environment?.canUpdate === true),
    /** A refused composition; null while the latest revision composed. */
    notice: declarations.data ? compositionNotice(declarations.data) : null,
    /** Included batteries the composition does not enforce. */
    attentionCount: files.filter(
      (file) => file.kind === "battery" && file.severity !== "ok",
    ).length,
    /** How a policy is written: OpenAPPA's own guide to its contracts. */
    guideUrl: "https://www.openappa.com/contracts",
  };
}

type PolicyView = "source" | "effective";

const NO_ENVIRONMENTS: PolicyEnvironment[] = [];

/**
 * The rules of an environment other than the built-in one, as the file its
 * list opens on. Null is the file a link opens before the environments are
 * read: which environment it is, and so what to load, is not known yet.
 */
function environmentRulesFile(
  environment: Pick<PolicyEnvironment, "id" | "name"> | null,
): PolicyFile {
  const path = environment ? environmentRulesPath(environment.name) : "";
  return {
    // One key per environment, so another's rules open as another file.
    key: environment
      ? `${ENVIRONMENT_RULES_ENTRY}:${environment.id}`
      : ENVIRONMENT_RULES_ENTRY,
    entry: null,
    path,
    name: baseName(path),
    kind: "environment",
    label: environment?.name ?? "",
    environmentId: environment?.id,
    disabled: false,
  };
}

/** What is open before a reader's files are known: nothing to load. */
const NO_FILE: PolicyFile = {
  key: "",
  entry: null,
  path: "",
  name: "",
  kind: "repository",
  label: "",
  disabled: true,
};

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}
