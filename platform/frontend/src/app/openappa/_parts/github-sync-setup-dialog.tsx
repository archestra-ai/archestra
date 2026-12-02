"use client";

import {
  type archestraApiTypes,
  DocsPage,
  type GitProvider,
} from "@archestra/shared";
import {
  AlertTriangle,
  ArrowLeft,
  BookMarked,
  Check,
  ChevronRight,
  ExternalLink,
  Github,
  LoaderCircle,
  Lock,
  Plus,
  RefreshCw,
} from "lucide-react";
import type * as React from "react";
import { useEffect, useRef, useState } from "react";
import { GitAccessStep } from "@/components/git/git-access-step";
import { GitProviderStep } from "@/components/git/git-provider-step";
import {
  ChoiceTile,
  ChoiceTiles,
  SetupStepper,
} from "@/components/git/git-setup-chrome";
import { AccessSummary } from "@/components/github-app-setup/access-summary";
import { AccountChip } from "@/components/github-app-setup/account-chip";
import { ClickPath } from "@/components/github-app-setup/click-path";
import {
  GITHUB_DOT_COM_WEB,
  GithubAccountFields,
  readGithubAccountFields,
} from "@/components/github-app-setup/github-account-fields";
import { GithubAppChoice } from "@/components/github-app-setup/github-app-choice";
import { GithubAppPicker } from "@/components/github-app-setup/github-app-picker";
import {
  openGithubWindow,
  postManifest,
} from "@/components/github-app-setup/github-app-window";
import { ManifestRow } from "@/components/github-app-setup/manifest-row";
import { GitHubConnectButton } from "@/components/github-connect-button";
import { RuntimeCredentialIcon } from "@/components/runtime-credential-icon";
import { StandardDialog } from "@/components/standard-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { FieldDescription } from "@/components/ui/field-description";
import {
  InlineNotice,
  InlineNoticeBody,
  InlineNoticeText,
} from "@/components/ui/inline-notice";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  RadioGroup,
  RadioGroupItem,
  radioCardClass,
} from "@/components/ui/radio-group";
import { SearchableSelect } from "@/components/ui/searchable-select";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { getFrontendDocsUrl } from "@/lib/docs/docs";
import {
  useGitCredentialNamespaces,
  useGitCredentials,
} from "@/lib/git-credentials.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useDebouncedValue } from "@/lib/hooks/use-debounced-value";
import {
  useAppaGithubAppAccounts,
  useAppaGithubAppRepositories,
  useAppaGithubRepositoryStatus,
  useAppaGithubSync,
  useAppaGithubSyncing,
  useConfigureAppaGithubSync,
  useCreateAppaGithubRepository,
  useDiscardAppaGithubApp,
  useInstallAppaGithubApp,
  usePendingAppaGithubApp,
  useStartAppaGithubApp,
  useUpdateAppaGithubSync,
} from "@/lib/openappa-github-sync.query";
import { useRuntimeCredentials } from "@/lib/runtime-credentials.query";
import { cn } from "@/lib/utils/tailwind";
import { onGithubAppSetup } from "./github-app-channel";
import { SetupChecklist } from "./self-service-setup-dialog";

/**
 * Sets up Git sync for the policy. The admin first picks GitHub or GitLab.
 *
 * GitHub gets the least access GitHub allows: the admin starts a policy
 * repository (or uses one they have) on github.com or GitHub Enterprise
 * Server, creates a GitHub App on the organization that owns it, installs the
 * App on just that repository, and picks the repository from what it can see.
 *
 * GitLab (cloud or self-managed) uses a saved token: the admin picks or adds
 * one, then creates a private project in a group the token can reach, or
 * picks an existing project.
 */
export function GithubSyncSetupDialog({
  onOpenChange,
  editing,
}: {
  onOpenChange: (open: boolean) => void;
  /** An App-backed source to change: the flow opens on its repository, filled in. */
  editing?: EditedSource;
}) {
  const appName = useAppName();
  const { data: canReadCredentials } = useHasPermissions({
    credential: ["read"],
  });
  const { data: canCreateCredentials } = useHasPermissions({
    credential: ["create"],
  });
  const credentials = useRuntimeCredentials(!!canReadCredentials);
  const [provider, setProvider] = useState<GitProvider | null>(
    editing?.provider ?? null,
  );
  const gitlab = provider === "gitlab";
  const [githubUrl, setGithubUrl] = useState(
    editing?.provider === "github" ? editing.webUrl : GITHUB_DOT_COM_WEB,
  );
  const [ownerInput, setOwnerInput] = useState(
    editing?.repo.split("/")[0] ?? "",
  );
  const accountFields = readGithubAccountFields({
    githubUrl,
    organization: ownerInput,
  });
  const github = accountFields.account;
  const owner = github?.login ?? "";
  const ready = !!github;
  // An App lives on one GitHub; only those on the same one can serve it.
  const apps =
    credentials.data?.filter(
      (credential) =>
        credential.allowOrganization &&
        credential.organizationConfigured &&
        credential.kind === "github_app" &&
        (!github ||
          (credential.githubUrl ?? DOT_COM_API).replace(/\/+$/, "") ===
            github.api),
    ) ?? [];
  const pending = usePendingAppaGithubApp(!!canCreateCredentials);
  const start = useStartAppaGithubApp();
  const install = useInstallAppaGithubApp();
  const discard = useDiscardAppaGithubApp();
  const create = useCreateAppaGithubRepository();
  const configure = useConfigureAppaGithubSync();
  // The wizard's own steps show what each sync brings: none toasts.
  const update = useUpdateAppaGithubSync({ quiet: true });
  const syncing = useAppaGithubSyncing();
  const saving = configure.isPending || create.isPending;
  // Done syncs at once, so the card shows what the setup brought about.
  const done = () => {
    if (!syncing) update.mutate({ action: "sync" });
    onOpenChange(false);
  };
  // Opened on a source that syncs: a pull now finds what is out of date and
  // opens the pull requests it needs, so the Finish step lists them.
  const connected = !!useAppaGithubSync().data?.source?.interval;
  const openSynced = useRef(false);
  const { mutate: syncNow } = update;
  useEffect(() => {
    if (!editing || !connected || openSynced.current) return;
    openSynced.current = true;
    if (!syncing) syncNow({ action: "sync" });
  }, [editing, connected, syncing, syncNow]);
  /** Steps leave the Finish step's run behind: opened again, it only reads. */
  const goTo = (target: Step) => {
    if (target === "connect" || step === "connect") setOutcome(null);
    setStep(target);
  };

  const [step, setStep] = useState<Step>(editing ? "repo" : "provider");
  const [origin, setOrigin] = useState<Origin | null>(
    editing ? "existing" : null,
  );
  const [openedTemplate, setOpenedTemplate] = useState(false);
  const [chosenMode, setMode] = useState<AppMode | null>(
    editing ? "pick" : null,
  );
  const [pickedId, setPickedId] = useState(
    editing?.provider === "github" ? editing.credentialId : "",
  );
  // GitLab: the saved token, then a new project in a group or an existing one.
  const [gitlabTokenId, setGitlabTokenId] = useState(
    editing?.provider === "gitlab" ? editing.credentialId : "",
  );
  const gitCredentials = useGitCredentials(!!canReadCredentials && gitlab);
  const gitlabToken =
    gitCredentials.data?.find((entry) => entry.id === gitlabTokenId) ?? null;
  const [projectMode, setProjectMode] = useState<"create" | "existing">(
    editing ? "existing" : "create",
  );
  const namespaces = useGitCredentialNamespaces(
    gitlab && step === "repo" && projectMode === "create"
      ? gitlabTokenId || null
      : null,
  );
  const [group, setGroup] = useState<string | null>(null);
  const chosenGroup = group ?? namespaces.data?.[1] ?? namespaces.data?.[0];
  const [projectName, setProjectName] = useState(FRESH_NAME);
  const [waiting, setWaiting] = useState<"create" | "install" | null>(null);
  const [installed, setInstalled] = useState<{
    id: string;
    name: string;
    account: string;
  } | null>(null);
  const [chosenRepo, setRepo] = useState(editing?.repo ?? "");
  // Self-service for the servers' editors. Every App created here already
  // has the Checks permission it posts the policy check with; an older one
  // gets it through Finish setup on the Git sync card. The environment
  // variable, while set, decides instead.
  const [chosenSelfService, setSelfService] = useState(
    editing?.selfService ?? true,
  );
  const syncStatus = useAppaGithubSync().data;
  const selfServiceEnvironment = syncStatus?.selfService.environment;
  const selfService = selfServiceEnvironment
    ? selfServiceEnvironment.value === "enabled"
    : chosenSelfService;
  // Whether the App merges each policy pull request Archestra opens, the
  // APPA Keeper's and each server's self-served rules, once its checks pass.
  // On for a new connection; editing keeps the saved choice. The environment
  // variable, while set, decides instead.
  const [chosenAutoMerge, setAutoMerge] = useState(
    editing ? editing.selfServiceAutoMerge : true,
  );
  const autoMergeEnvironment = syncStatus?.autoMerge?.environment;
  const autoMerge = autoMergeEnvironment
    ? autoMergeEnvironment.value === "enabled"
    : chosenAutoMerge;
  const [advanced, setAdvanced] = useState(false);
  const [refreshed, setRefreshed] = useState(false);
  const [ref, setRef] = useState(editing?.ref ?? "");
  const [path, setPath] = useState(editing?.path ?? "appa.toml");
  const [validations, setValidations] = useState(
    editing?.validationDirectory || DEFAULT_VALIDATIONS,
  );
  // Where each MCP server's rules file goes, beside the policy file, with
  // self-service on: the policy then includes `<folder>/*.toml`.
  const [selfServiceFolder, setSelfServiceFolder] = useState(
    editing?.selfServiceDirectory || DEFAULT_SELF_SERVICE_FOLDER,
  );
  const [interval, setSyncInterval] = useState<SyncInterval>(
    editing?.interval ?? DEFAULT_SYNC_INTERVAL,
  );
  // The save or connect the Finish step runs first; none when the step
  // is opened again to read what is in place.
  const [outcome, setOutcome] = useState<(() => Promise<unknown>) | null>(null);

  const accounts = useAppaGithubAppAccounts(
    (step === "app" || step === "selfService" || step === "repo") &&
      !gitlab &&
      !!canReadCredentials &&
      apps.length > 0,
  );
  const createdApp = pending.data ?? null;
  // An App created earlier still awaits installation: pick up where setup stopped.
  const mode: AppMode =
    chosenMode ?? (createdApp || !apps.length ? "create" : "fork");
  const appId = gitlab
    ? gitlabTokenId || null
    : mode === "pick"
      ? pickedId || null
      : (installed?.id ?? null);
  const creatingProject = gitlab && projectMode === "create";
  const appLabel =
    mode === "pick"
      ? apps.find((app) => app.id === pickedId)?.name
      : installed?.name;
  const repositories = useAppaGithubAppRepositories(
    (step === "selfService" || step === "repo") && !creatingProject
      ? appId
      : null,
  );
  // A fresh setup just created the repository; offer it without a search.
  const repo =
    chosenRepo ||
    (origin === "fresh"
      ? (repositories.data?.repositories.find(
          (entry) =>
            entry.template ||
            entry.fullName.toLowerCase().endsWith(`/${FRESH_NAME}`),
        )?.fullName ?? "")
      : "");
  const location = {
    ref: ref.trim() || undefined,
    path: path.trim() && path.trim() !== "appa.toml" ? path.trim() : undefined,
    validationDirectory:
      validations.trim().replace(/\/+$/, "") &&
      validations.trim().replace(/\/+$/, "") !== DEFAULT_VALIDATIONS
        ? validations.trim().replace(/\/+$/, "")
        : undefined,
  };
  const serversFolder = selfServiceFolder.trim().replace(/^\/+|\/+$/g, "");
  const serversFolderValid =
    !selfService ||
    gitlab ||
    (SELF_SERVICE_FOLDER.test(serversFolder) &&
      serversFolder !== "batteries" &&
      !serversFolder.startsWith("batteries/"));
  const locationValid =
    (!location.path || POLICY_PATH.test(location.path)) &&
    (!location.validationDirectory ||
      DIRECTORY_PATH.test(location.validationDirectory)) &&
    serversFolderValid;
  const validationFolder = location.validationDirectory ?? DEFAULT_VALIDATIONS;
  const lookupKey =
    repo && locationValid ? JSON.stringify([repo, location]) : null;
  const checked = useDebouncedValue(lookupKey, 400);
  const repoLookup = useAppaGithubRepositoryStatus(
    step === "repo" && !creatingProject && appId && checked && lookupKey
      ? { credentialId: appId, repo, ...location }
      : null,
  );
  const lookedUp: RepositoryStatus =
    checked !== lookupKey || repoLookup.isPending
      ? "checking"
      : repoLookup.isError
        ? "failed"
        : (repoLookup.data?.status ?? "checking");
  // The repository already syncing is neither seeded nor replaced: it is kept.
  const keepsSource =
    !!editing && provider === editing.provider && repo === editing.repo;
  // The repository already syncing that can't be reached was most likely
  // deleted or renamed since: say so, not just that access is missing.
  const repoStatus: RepositoryStatus = !keepsSource
    ? lookedUp
    : USABLE.has(lookedUp)
      ? "current"
      : lookedUp === "unreachable"
        ? "missing"
        : lookedUp;

  // Installing saves the new App as a credential and clears it from setup, so
  // remember it to recognize it in the saved Apps and carry on with it.
  const [newApp, setNewApp] = useState<{
    appId: string;
    account: string;
  } | null>(null);
  useEffect(() => {
    if (createdApp)
      setNewApp({ appId: createdApp.appId, account: createdApp.account });
  }, [createdApp]);
  const savedNewApp = newApp
    ? apps.find((app) => app.appId === newApp.appId)
    : undefined;
  useEffect(() => {
    if (step !== "app" || installed || !savedNewApp || !newApp) return;
    setInstalled({
      id: savedNewApp.id,
      name: savedNewApp.name,
      account: newApp.account,
    });
    setWaiting(null);
    setMode("create");
    setStep("selfService");
  }, [step, installed, savedNewApp, newApp]);

  // Resume a setup whose App exists on an account.
  useEffect(() => {
    if (!createdApp) return;
    setGithubUrl(new URL(createdApp.accountUrl).origin);
    setOwnerInput(createdApp.account);
  }, [createdApp]);

  // The callback tab reports back once GitHub finishes each step.
  const onSetupStep = useRef<(done: "created" | "installed") => void>(() => {});
  onSetupStep.current = (done) => {
    if (done === "installed") return checkInstall();
    setWaiting(null);
    pending.refetch();
  };
  useEffect(() => onGithubAppSetup((done) => onSetupStep.current(done)), []);

  function openTemplate() {
    if (!github) return;
    const url = new URL(`${github.web}/new`);
    // Off github.com the template is out of reach: start empty, setup fills it.
    if (github.dotCom) {
      url.searchParams.set("template_owner", TEMPLATE.owner);
      url.searchParams.set("template_name", TEMPLATE.name);
    }
    url.searchParams.set("owner", owner);
    url.searchParams.set("name", FRESH_NAME);
    url.searchParams.set("visibility", "private");
    window.open(url, "_blank", "noopener");
    setOpenedTemplate(true);
  }

  function createApp() {
    if (!github || !ready) return;
    // Open the tab inside the click so the browser does not block it.
    const tab = openGithubWindow("about:blank", GITHUB_WINDOW);
    setWaiting("create");
    start.mutate(
      { githubUrl: github.web, owner },
      {
        onSuccess: (manifest) => {
          if (manifest) postManifest(manifest, GITHUB_WINDOW);
          else tab?.close();
        },
        onError: () => {
          tab?.close();
          setWaiting(null);
        },
      },
    );
  }

  function installApp() {
    if (!createdApp) return;
    install.reset();
    openGithubWindow(createdApp.installUrl, GITHUB_WINDOW);
    setWaiting("install");
  }

  function checkInstall() {
    // GitHub's return tab can report the install twice; one check is enough.
    if (install.isPending) return;
    install.mutate(undefined, {
      onSuccess: (result) => {
        if (result?.status !== "installed") return;
        setInstalled(result);
        setWaiting(null);
        // The new App is now one of the saved ones; stay on it rather than
        // falling back to the "which App" choice, and move on to self-service.
        setMode("create");
        setStep("selfService");
      },
      onError: () => setWaiting(null),
    });
  }

  // A reload often finishes too fast to notice; confirm it briefly.
  async function refreshRepositories() {
    setRefreshed(false);
    await repositories.refetch();
    setRefreshed(true);
    setTimeout(() => setRefreshed(false), 2000);
  }

  function connect() {
    if (!appId || (!repo && !creatingProject)) return;
    const credential = gitlab
      ? { gitlabTokenId: appId }
      : { githubAppConfigId: appId };
    setStep("connect");
    const withSelfService = !gitlab && selfService;
    // The Finish step runs the save or the connect first; a setup pull request
    // that carries the current policy is named on its first row.
    const setupPullOf = (data: {
      source?: {
        repo?: string | null;
        setupPullRequestNumber?: number | null;
      } | null;
    }) => {
      const number = data.source?.setupPullRequestNumber;
      return number && data.source?.repo && github
        ? {
            setupPull: {
              number,
              url: `${github.web}/${data.source.repo}/pull/${number}`,
            },
          }
        : {};
    };
    if (keepsSource) {
      const body = {
        repo,
        ref: location.ref ?? null,
        path: location.path ?? "appa.toml",
        interval,
        validationDirectory: validationFolder,
        githubPatId: null,
        githubAppConfigId: null,
        gitlabTokenId: null,
        ...credential,
        selfService: withSelfService,
        selfServiceDirectory: serversFolder || DEFAULT_SELF_SERVICE_FOLDER,
        // A GitHub App merges; a GitLab token never does.
        selfServiceAutoMerge: !gitlab && chosenAutoMerge,
      };
      setOutcome(() => () => configure.mutateAsync(body).then(setupPullOf));
      return;
    }
    // GitLab nests groups: the project is the last segment, its group the rest.
    const slash = repo.lastIndexOf("/");
    const body = {
      ...(creatingProject
        ? { owner: chosenGroup ?? "", name: projectName.trim() }
        : { owner: repo.slice(0, slash), name: repo.slice(slash + 1) }),
      ...credential,
      interval,
      selfService: withSelfService,
      ...(withSelfService && serversFolder !== DEFAULT_SELF_SERVICE_FOLDER
        ? { selfServiceDirectory: serversFolder }
        : {}),
      ...(gitlab ? {} : { selfServiceAutoMerge: chosenAutoMerge }),
      existing: !creatingProject,
      // Editing moves the running sync to the new repository, created or not.
      ...((!creatingProject || editing) && { replace: !!editing }),
      ...location,
    };
    setOutcome(() => () => create.mutateAsync(body).then(setupPullOf));
  }

  function back() {
    if (gitlab) return setStep(step === "repo" ? "app" : "provider");
    if (step === "start") {
      // The template panel goes back to the choice; the choice, to the host.
      if (origin === "fresh") return setOrigin(null);
      return setStep("provider");
    }
    if (step === "repo") return setStep("selfService");
    if (step === "selfService") {
      setStep("app");
      // A lone App was picked for the admin; go back to the choice, not a list of one.
      if (mode === "pick" && apps.length === 1) setMode("fork");
      return;
    }
    if (mode !== "fork" && apps.length > 0 && !createdApp)
      return setMode("fork");
    setStep("start");
    // An existing repository has nothing to do on the first step: go back to the choice.
    if (origin === "existing") setOrigin(null);
  }

  const policyDocsUrl = getFrontendDocsUrl(
    DocsPage.PlatformAiToolGuardrailsGitSync,
  );
  const wizardSteps = gitlab ? GITLAB_STEPS : GITHUB_STEPS;
  const header = headerFor({
    githubApp: appLabel ?? null,
    editing: !!editing,
    step,
    origin,
    mode,
    appName,
    dotCom: github?.dotCom ?? true,
    gitlab,
  });
  const loadingApps =
    credentials.isPending || (!!canCreateCredentials && pending.isPending);

  // Self-service, on its own step after the GitHub App, with its folder.
  const selfServiceChoice = (
    <div className="flex items-start gap-3">
      <Checkbox
        id="github-sync-self-service"
        className="mt-0.5"
        checked={selfService}
        disabled={!!selfServiceEnvironment}
        onCheckedChange={(checked) => setSelfService(checked === true)}
      />
      <div className="space-y-1">
        <Label htmlFor="github-sync-self-service">
          MCP Guardrails Self-Service
        </Label>
        <FieldDescription>
          MCP owners can manage their guardrails.{" "}
          <a
            href={`${policyDocsUrl}#mcp-guardrails-self-service`}
            target="_blank"
            rel="noreferrer"
            className="text-primary underline underline-offset-2 hover:text-primary/80"
          >
            Learn more
          </a>
        </FieldDescription>
        {selfServiceEnvironment ? (
          <FieldDescription>
            Set with{" "}
            <code className="font-mono">
              {selfServiceEnvironment.variable}={selfServiceEnvironment.value}
            </code>
            . Unset the environment variable to choose here.
          </FieldDescription>
        ) : null}
        {selfService && mode === "pick" && !editing ? (
          // An App from before self-service may lack the permission the
          // check is posted with; the card's Finish setup asks for it.
          <FieldDescription>
            An App created before self-service may lack the Checks permission.
            Finish setup on the Git sync card asks for it.
          </FieldDescription>
        ) : null}
      </div>
    </div>
  );

  return (
    <StandardDialog
      open
      onOpenChange={onOpenChange}
      title={header.title}
      description={header.description}
      size="medium"
      className="h-[min(36rem,85dvh)]"
      headerClassName="min-h-[5.25rem] justify-center"
      beforeBody={
        <div className="shrink-0 border-b px-4 py-3">
          <SetupStepper
            steps={wizardSteps.map((entry) => entry.label)}
            current={wizardSteps.findIndex((entry) => entry.id === step)}
            // Done steps open again; editing a source unlocks every step, the
            // Finish step included. A connect that just ran ends the setup.
            onSelect={(index) => {
              const target = wizardSteps[index];
              if (target && !saving) goTo(target.id);
            }}
            selectable={(index) =>
              !saving &&
              (editing
                ? index < wizardSteps.length
                : step !== "connect" &&
                  index < wizardSteps.findIndex((entry) => entry.id === step))
            }
          />
        </div>
      }
      bodyClassName="space-y-5"
      footer={
        <>
          {step !== "connect" && step !== "provider" ? (
            <Button
              key="back"
              type="button"
              variant="ghost"
              className="mr-auto"
              onClick={back}
            >
              <ArrowLeft />
              <span>Back</span>
            </Button>
          ) : null}
          {step === "connect" ? (
            <Button key="done" type="button" disabled={saving} onClick={done}>
              <span>Done</span>
            </Button>
          ) : (
            <Button
              key="cancel"
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              <span>Cancel</span>
            </Button>
          )}
          {step === "start" && origin === "fresh" ? (
            <Button
              key="continue-start"
              type="button"
              onClick={() => setStep("app")}
            >
              <span>Continue</span>
            </Button>
          ) : null}
          {step === "selfService" ? (
            <Button
              key="continue-self-service"
              type="button"
              disabled={!serversFolderValid}
              onClick={() => setStep("repo")}
            >
              <span>Continue</span>
            </Button>
          ) : null}
          {step === "app" && (gitlab || mode !== "fork") ? (
            <Button
              key="continue-app"
              type="button"
              disabled={!appId}
              onClick={() => setStep(gitlab ? "repo" : "selfService")}
            >
              <span>Continue</span>
            </Button>
          ) : null}
          {step === "repo" ? (
            <Button
              key="connect"
              type="button"
              disabled={
                creatingProject
                  ? !locationValid ||
                    !PROJECT_NAME.test(projectName.trim()) ||
                    chosenGroup === undefined
                  : !repo || !locationValid || !USABLE.has(repoStatus)
              }
              onClick={connect}
            >
              <span>
                {editing
                  ? "Save"
                  : creatingProject
                    ? "Create project"
                    : gitlab
                      ? "Connect project"
                      : "Connect repository"}
              </span>
            </Button>
          ) : null}
        </>
      }
    >
      {step === "provider" ? (
        <GitProviderStep
          onPick={(picked) => {
            // Moving an edited source to the other host starts that host fresh:
            // the old repository means nothing there.
            const sameHost = editing?.provider === picked;
            setRepo(sameHost ? editing.repo : "");
            setOwnerInput(sameHost ? editing.repo.split("/")[0] : "");
            setRef(sameHost ? (editing.ref ?? "") : "");
            setOrigin(sameHost ? "existing" : null);
            setProjectMode(sameHost ? "existing" : "create");
            setProvider(picked);
            setStep(picked === "gitlab" ? "app" : "start");
          }}
        />
      ) : null}

      {step === "app" && gitlab ? (
        <GitAccessStep
          provider="gitlab"
          allowPublic={false}
          access={
            gitlabToken ? { kind: "credential", credential: gitlabToken } : null
          }
          onAccessChange={(access) =>
            setGitlabTokenId(
              access?.kind === "credential" ? access.credential.id : "",
            )
          }
        />
      ) : null}

      {step === "start" && origin !== "fresh" ? (
        <GithubAccountFields
          idPrefix="github-sync"
          githubUrl={githubUrl}
          onGithubUrlChange={setGithubUrl}
          organization={ownerInput}
          onOrganizationChange={setOwnerInput}
          organizationHelp="The GitHub organization for the policy repository."
          urlError={accountFields.urlError}
          organizationError={accountFields.organizationError}
        />
      ) : null}

      {step === "start" && origin !== "fresh" ? (
        <ChoiceTiles>
          <ChoiceTile
            disabled={!ready}
            onClick={() => setOrigin("fresh")}
            visual={
              <span className="flex size-9 items-center justify-center rounded-lg border border-dashed">
                <Plus className="size-4 text-muted-foreground" />
              </span>
            }
            title="Start fresh"
            body={
              github && !github.dotCom
                ? `Create an empty private repository. ${appName} adds the OpenAPPA files.`
                : "Create a private repository from the OpenAPPA template."
            }
          />
          <ChoiceTile
            disabled={!ready}
            onClick={() => {
              setOrigin("existing");
              setStep("app");
            }}
            visual={
              <span className="flex size-9 items-center justify-center rounded-lg border bg-muted/40">
                <Github className="size-4" />
              </span>
            }
            title="Use an existing repository"
            body="One that already holds an OpenAPPA policy."
          />
        </ChoiceTiles>
      ) : null}

      {step === "start" && origin === "fresh" ? (
        <div className="flex items-center gap-4 rounded-lg border bg-card p-4">
          <div className="min-w-0 flex-1 space-y-1">
            <p className="text-sm font-medium">
              {github?.dotCom
                ? "Create it from the OpenAPPA template"
                : "Create an empty repository"}
            </p>
            <p className="text-xs text-muted-foreground">
              {openedTemplate ? (
                <span>Created it on GitHub? Continue to connect it.</span>
              ) : (
                <ClickPath
                  steps={
                    github?.dotCom ? NEW_REPOSITORY_PATH : EMPTY_REPOSITORY_PATH
                  }
                />
              )}
            </p>
          </div>
          {openedTemplate ? (
            // GitHub has no callback for repository creation; the repository
            // list on the last step shows whether it worked.
            <div className="flex shrink-0 flex-col items-end gap-0.5">
              <span className="flex items-center gap-1 text-xs text-muted-foreground">
                <Check className="size-3.5 text-emerald-600" aria-hidden />
                <span>Opened on GitHub</span>
              </span>
              <Button
                type="button"
                variant="link"
                size="xs"
                className="h-auto px-0 text-xs text-muted-foreground"
                onClick={openTemplate}
              >
                <span>Open again</span>
              </Button>
            </div>
          ) : (
            <GitHubConnectButton
              label="Create on GitHub"
              onClick={openTemplate}
            />
          )}
        </div>
      ) : null}

      {step === "selfService" ? (
        <div className="space-y-5">
          {selfServiceChoice}
          {selfService ? (
            // Under the checkbox's text, on its left edge.
            <div className="space-y-2 pl-7">
              <Label htmlFor="github-sync-self-service-folder">
                Self-service folder
              </Label>
              <FieldDescription>
                Each MCP server policy file goes here.
              </FieldDescription>
              <Input
                id="github-sync-self-service-folder"
                value={selfServiceFolder}
                placeholder={DEFAULT_SELF_SERVICE_FOLDER}
                autoComplete="off"
                data-1p-ignore
                spellCheck={false}
                aria-invalid={!serversFolderValid}
                onChange={(event) => setSelfServiceFolder(event.target.value)}
              />
              {serversFolderValid ? null : (
                <p className="text-xs text-destructive">
                  Use a folder path such as <code>rules/servers</code>.
                  Wildcards and <code>..</code> are not allowed.
                </p>
              )}
            </div>
          ) : null}
        </div>
      ) : null}

      {step === "app" && !gitlab && loadingApps ? (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <LoaderCircle className="size-3 animate-spin" />
          <span>Loading GitHub Apps…</span>
        </p>
      ) : null}

      {step === "app" && !gitlab && !loadingApps && mode === "fork" ? (
        <GithubAppChoice
          icons={apps.map((app) => app.icon)}
          appName={appName}
          canCreate={!!canCreateCredentials}
          onUseExisting={() => {
            setMode("pick");
            // With one App there is nothing to choose: use it.
            if (apps.length === 1) {
              setPickedId(apps[0].id);
              setStep("selfService");
            }
          }}
          onCreate={() => setMode("create")}
        />
      ) : null}

      {step === "app" && !gitlab && !loadingApps && mode === "pick" ? (
        <div className="space-y-3">
          <GithubAppPicker
            idPrefix="github-sync-app"
            value={pickedId}
            onChange={setPickedId}
            apps={apps.map((app) => ({
              id: app.id,
              name: app.name,
              icon: app.icon,
              account:
                accounts.data?.find((entry) => entry.id === app.id)?.account ??
                null,
            }))}
          />
          {canCreateCredentials ? (
            // An edited source opens on its App; creating another is a
            // step away, not a guess at Back.
            <Button
              type="button"
              variant="link"
              size="xs"
              className="h-auto px-0 text-muted-foreground"
              onClick={() => setMode("create")}
            >
              <span>Create a new GitHub App instead</span>
            </Button>
          ) : null}
        </div>
      ) : null}

      {step === "app" && !gitlab && !loadingApps && mode === "create" ? (
        canCreateCredentials ? (
          <div className="space-y-4">
            <ol className="overflow-hidden rounded-lg border bg-card">
              <ManifestRow
                index={1}
                title="Create the App on GitHub"
                hint={`Owned by ${owner}.`}
                inlineAction
                waiting={waiting === "create"}
                error={start.error?.message}
                onCheckAgain={() => {
                  setWaiting(null);
                  pending.refetch();
                }}
                result={
                  installed && !createdApp ? (
                    <>
                      <span className="text-sm text-muted-foreground">
                        Created
                      </span>
                      <span className="truncate text-sm font-medium">
                        {installed.name}
                      </span>
                    </>
                  ) : createdApp ? (
                    <>
                      <span className="text-sm text-muted-foreground">
                        Created
                      </span>
                      <a
                        className="truncate text-sm font-medium underline-offset-4 hover:underline"
                        href={createdApp.htmlUrl}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {createdApp.name}
                      </a>
                      {installed ? null : (
                        <Button
                          type="button"
                          variant="link"
                          size="xs"
                          className="h-auto px-0 text-muted-foreground"
                          disabled={discard.isPending}
                          onClick={() =>
                            discard.mutate(undefined, {
                              onSuccess: () => setWaiting(null),
                            })
                          }
                        >
                          <span>Start over</span>
                        </Button>
                      )}
                    </>
                  ) : null
                }
                action={
                  <GitHubConnectButton
                    label="Create App"
                    pending={start.isPending}
                    disabled={!ready}
                    onClick={createApp}
                  />
                }
              />
              <ManifestRow
                index={2}
                title="Install it on the policy repository"
                hint={<ClickPath steps={INSTALL_PATH} />}
                locked={!createdApp && !installed}
                inlineAction
                waiting={waiting === "install" || install.isPending}
                error={install.error?.message}
                onCheckAgain={checkInstall}
                result={
                  installed ? (
                    <>
                      <span className="text-sm text-muted-foreground">
                        Installed on
                      </span>
                      <AccountChip account={installed.account} />
                    </>
                  ) : null
                }
                action={
                  <GitHubConnectButton
                    label="Install on GitHub"
                    disabled={!createdApp}
                    onClick={installApp}
                  />
                }
              />
            </ol>
            {createdApp ? (
              <AppLogoTip settingsUrl={createdApp.settingsUrl} />
            ) : null}
            {/* Checks posts the policy check on each pull request, asked for
                up front so turning self-service on later changes nothing;
                Workflows keeps the repository's validation workflow current. */}
            <AccessSummary
              intro="The App only needs the policy repository, nothing else in the organization:"
              permissions={[
                "Contents",
                "Pull requests",
                "Checks",
                "Workflows",
              ].map((name) => ({ name, access: "Read & write" }))}
            />
          </div>
        ) : (
          <InlineNotice variant="info">
            <InlineNoticeText className="flex-1">
              Ask an administrator who can create credentials to set up the
              GitHub App.
            </InlineNoticeText>
          </InlineNotice>
        )
      ) : null}

      {step === "repo" ? (
        <div className="space-y-4">
          {gitlab ? (
            <SelectedAppBar
              provider="gitlab"
              name={gitlabToken?.name ?? "GitLab token"}
              icon="logo:gitlab"
              account={gitlabToken ? new URL(gitlabToken.webUrl).host : null}
              onChange={back}
            />
          ) : (
            <SelectedAppBar
              provider="github"
              name={appLabel ?? "GitHub App"}
              url={
                accounts.data?.find((entry) => entry.id === appId)?.url ?? null
              }
              icon={
                mode === "pick"
                  ? (apps.find((app) => app.id === pickedId)?.icon ?? null)
                  : (apps.find((app) => app.id === installed?.id)?.icon ?? null)
              }
              account={
                mode === "pick"
                  ? (accounts.data?.find((entry) => entry.id === pickedId)
                      ?.account ?? null)
                  : (installed?.account ?? null)
              }
              onChange={back}
            />
          )}
          {gitlab && editing?.provider !== "gitlab" ? (
            <RadioGroup
              value={projectMode}
              onValueChange={(value) =>
                setProjectMode(value as "create" | "existing")
              }
              className="grid-cols-2 gap-2"
              aria-label="Policy project"
            >
              {(
                [
                  ["create", "New project"],
                  ["existing", "Existing project"],
                ] as const
              ).map(([value, label]) => (
                <Label
                  key={value}
                  htmlFor={`gitlab-project-${value}`}
                  className={cn(
                    radioCardClass(),
                    "flex cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2.5 font-normal",
                  )}
                >
                  <RadioGroupItem
                    value={value}
                    id={`gitlab-project-${value}`}
                  />
                  <span className="text-sm font-medium">{label}</span>
                </Label>
              ))}
            </RadioGroup>
          ) : null}
          {creatingProject ? (
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="gitlab-project-group">Group</Label>
                {namespaces.isPending ? (
                  <div className="flex h-9 items-center gap-2 rounded-md border px-3 text-sm text-muted-foreground">
                    <LoaderCircle className="size-3.5 animate-spin" />
                    <span>Loading…</span>
                  </div>
                ) : (
                  <Select
                    value={chosenGroup === "" ? PERSONAL : (chosenGroup ?? "")}
                    onValueChange={(value) =>
                      setGroup(value === PERSONAL ? "" : value)
                    }
                  >
                    <SelectTrigger id="gitlab-project-group" className="w-full">
                      <SelectValue placeholder="Choose a group" />
                    </SelectTrigger>
                    <SelectContent position="popper">
                      {(namespaces.data ?? []).map((entry) => (
                        <SelectItem
                          key={entry || PERSONAL}
                          value={entry || PERSONAL}
                        >
                          {entry || "Your namespace"}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </div>
              <div className="space-y-2">
                <Label htmlFor="gitlab-project-name">Project name</Label>
                <Input
                  id="gitlab-project-name"
                  value={projectName}
                  autoComplete="off"
                  data-1p-ignore
                  spellCheck={false}
                  aria-invalid={!PROJECT_NAME.test(projectName.trim())}
                  onChange={(event) => setProjectName(event.target.value)}
                />
              </div>
              <p className="text-xs text-muted-foreground sm:col-span-2">
                Private. {appName} adds the OpenAPPA files.
              </p>
              {namespaces.isError ? (
                <InlineNotice variant="error" className="sm:col-span-2">
                  <AlertTriangle aria-hidden />
                  <span className="font-medium">Couldn't load groups</span>
                  <InlineNoticeText className="flex-1">
                    {namespaces.error.message}
                  </InlineNoticeText>
                </InlineNotice>
              ) : null}
            </div>
          ) : null}
          {creatingProject ? null : (
            <div className="space-y-2">
              <Label htmlFor="github-sync-repo">
                {gitlab ? "Project" : "Repository"}
              </Label>
              {gitlab ? (
                <FieldDescription>
                  Projects the token can reach.
                </FieldDescription>
              ) : repositories.data?.manageUrl ? (
                // The dialog's header already says whose repositories these are.
                <FieldDescription>
                  <span>Don't see yours?</span>{" "}
                  <RepositoryAccessPath
                    manageUrl={repositories.data.manageUrl}
                  />
                </FieldDescription>
              ) : null}
              {repositories.isPending ? (
                <div className="flex h-10 items-center gap-2 rounded-md border px-3 text-sm text-muted-foreground">
                  <LoaderCircle className="size-3.5 animate-spin" />
                  <span>Loading repositories…</span>
                </div>
              ) : repositories.data?.repositories.length ? (
                // The refresh sits beside the list it reads again.
                <div className="flex items-center gap-2">
                  <SearchableSelect
                    id="github-sync-repo"
                    className={cn(
                      "h-10 min-w-0 flex-1",
                      repoStatus === "missing" && "border-destructive",
                    )}
                    value={repo}
                    onValueChange={setRepo}
                    aria-invalid={
                      repoStatus === "missing" || repoStatus === "unreachable"
                    }
                    placeholder={
                      gitlab ? "Choose a project" : "Choose a repository"
                    }
                    searchPlaceholder={
                      gitlab ? "Search projects…" : "Search repositories…"
                    }
                    emptyMessage={
                      gitlab ? "No project matches." : "No repository matches."
                    }
                    listClassName="max-h-72"
                    items={[
                      ...repositories.data.repositories.map((entry) => ({
                        value: entry.fullName,
                        label: entry.fullName,
                        searchText: `${entry.fullName} ${entry.description ?? ""}`,
                        content: <RepositoryOption repository={entry} />,
                        selectedContent: (
                          <RepositoryOption repository={entry} compact />
                        ),
                      })),
                      // Keep the gone repository visible, marked, but not pickable.
                      ...(repoStatus === "missing" &&
                      !repositories.data.repositories.some(
                        (entry) => entry.fullName === repo,
                      )
                        ? [
                            {
                              value: repo,
                              label: repo,
                              disabled: true,
                              content: <MissingRepositoryOption repo={repo} />,
                              selectedContent: (
                                <MissingRepositoryOption repo={repo} />
                              ),
                            },
                          ]
                        : []),
                    ]}
                  />
                  {repositories.data.manageUrl ? (
                    <Button
                      type="button"
                      variant="outline"
                      className="shrink-0"
                      disabled={repositories.isFetching}
                      onClick={refreshRepositories}
                      aria-live="polite"
                    >
                      {refreshed ? (
                        <Check
                          className="text-emerald-600 dark:text-emerald-500"
                          aria-hidden
                        />
                      ) : (
                        <RefreshCw
                          className={cn(
                            repositories.isFetching && "animate-spin",
                          )}
                          aria-hidden
                        />
                      )}
                      <span>Refresh</span>
                      {repositories.isFetching ? (
                        <span className="sr-only">Refreshing</span>
                      ) : refreshed ? (
                        <span className="sr-only">Refreshed</span>
                      ) : null}
                    </Button>
                  ) : null}
                </div>
              ) : (
                <InlineNotice
                  variant={repositories.isError ? "error" : "warning"}
                >
                  <AlertTriangle aria-hidden />
                  <span className="font-medium">
                    {repositories.isError
                      ? "Couldn't load repositories"
                      : "No repositories yet"}
                  </span>
                  <InlineNoticeText className="flex-1">
                    {repositories.isError ? (
                      <span>{repositories.error.message}</span>
                    ) : gitlab ? (
                      <span>The token can't reach any project.</span>
                    ) : (
                      <span>
                        {`${appLabel ? `The ${appLabel} App` : "The App"} can't access any.`}{" "}
                        <RepositoryAccessPath
                          manageUrl={repositories.data?.manageUrl ?? null}
                        />
                      </span>
                    )}
                  </InlineNoticeText>
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    className="ml-auto h-auto px-0 text-xs text-inherit"
                    data-slot="inline-notice-action"
                    disabled={repositories.isFetching}
                    onClick={() => repositories.refetch()}
                  >
                    <span>Try again</span>
                  </Button>
                </InlineNotice>
              )}
            </div>
          )}
          {repo && !creatingProject ? (
            <RepositoryNotice
              repo={repo}
              path={location.path ?? "appa.toml"}
              folder={validationFolder}
              status={repoStatus}
              validations={repoLookup.data?.validations ?? null}
              error={repoLookup.error?.message}
              manageUrl={repositories.data?.manageUrl ?? null}
              gitlab={gitlab}
            />
          ) : null}
          <div className="space-y-2">
            <Label htmlFor="github-sync-interval">Sync schedule</Label>
            <FieldDescription>
              {`How often to check the branch for merged ${gitlab ? "merge requests" : "pull requests"}.`}
            </FieldDescription>
            <SyncScheduleSelect
              id="github-sync-interval"
              value={interval}
              onValueChange={setSyncInterval}
            />
          </div>
          {gitlab ? null : (
            <div className="flex items-start gap-3">
              <Checkbox
                id="github-sync-auto-merge"
                className="mt-0.5"
                checked={autoMerge}
                disabled={!!autoMergeEnvironment}
                onCheckedChange={(checked) => setAutoMerge(checked === true)}
              />
              <div className="space-y-1">
                <Label htmlFor="github-sync-auto-merge">
                  Auto-merge pull requests
                </Label>
                <FieldDescription>
                  Guardrails changes made here merge once their checks pass,
                  without GitHub access.
                </FieldDescription>
                {autoMergeEnvironment ? (
                  <FieldDescription>
                    Set with{" "}
                    <code className="font-mono">
                      {autoMergeEnvironment.variable}=
                      {autoMergeEnvironment.value}
                    </code>
                    . Unset the environment variable to choose here.
                  </FieldDescription>
                ) : null}
              </div>
            </div>
          )}
          <Collapsible open={advanced} onOpenChange={setAdvanced}>
            <CollapsibleTrigger className="group flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground">
              <ChevronRight className="size-3.5 transition-transform group-data-[state=open]:rotate-90" />
              <span>Advanced</span>
              <span className="font-normal text-muted-foreground/70">
                (branch, policy file, validations)
              </span>
            </CollapsibleTrigger>
            <CollapsibleContent className="pt-3">
              <div className="grid gap-x-3 gap-y-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="github-sync-ref">Branch</Label>
                  <FieldDescription>Where the policy is read.</FieldDescription>
                  <Input
                    id="github-sync-ref"
                    value={ref}
                    placeholder="Default branch"
                    autoComplete="off"
                    data-1p-ignore
                    spellCheck={false}
                    onChange={(event) => setRef(event.target.value)}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="github-sync-path">Policy file</Label>
                  <FieldDescription>
                    Path from the repository root.
                    <DocsLink href={policyDocsUrl} />
                  </FieldDescription>
                  <Input
                    id="github-sync-path"
                    value={path}
                    placeholder="appa.toml"
                    autoComplete="off"
                    data-1p-ignore
                    spellCheck={false}
                    aria-invalid={
                      !!location.path && !POLICY_PATH.test(location.path)
                    }
                    onChange={(event) => setPath(event.target.value)}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="github-sync-validations">
                    Validations folder
                  </Label>
                  <FieldDescription>
                    Files that test the policy.
                    <DocsLink href={VALIDATION_GUIDE_URL} />
                  </FieldDescription>
                  <Input
                    id="github-sync-validations"
                    value={validations}
                    placeholder={DEFAULT_VALIDATIONS}
                    autoComplete="off"
                    data-1p-ignore
                    spellCheck={false}
                    aria-invalid={
                      !!location.validationDirectory &&
                      !DIRECTORY_PATH.test(location.validationDirectory)
                    }
                    onChange={(event) => setValidations(event.target.value)}
                  />
                </div>
              </div>
            </CollapsibleContent>
          </Collapsible>
          {(keepsSource ? configure.error : create.error) ? (
            <InlineNotice variant="error">
              <AlertTriangle aria-hidden />
              <span className="font-medium">
                {keepsSource
                  ? "Couldn't save"
                  : `Couldn't connect ${creatingProject ? projectName.trim() : repo}`}
              </span>
              <InlineNoticeText className="basis-full pl-5">
                {(keepsSource ? configure.error : create.error)?.message}
              </InlineNoticeText>
            </InlineNotice>
          ) : null}
        </div>
      ) : null}

      {step === "connect" ? (
        <SetupChecklist
          key={outcome ? "run" : "read"}
          run={outcome ?? undefined}
          labels={{
            pending: editing
              ? "Save Git sync and pull the policy"
              : gitlab
                ? "Connect the project and pull the policy"
                : "Connect the repository and pull the policy",
            done: editing
              ? "Git sync saved and the policy pulled"
              : gitlab
                ? "Project connected and the policy pulled"
                : "Repository connected and the policy pulled",
            proposed: editing
              ? "Git sync saved"
              : gitlab
                ? "Project connected"
                : "Repository connected",
            failed: editing
              ? "Could not save Git sync"
              : gitlab
                ? "Could not connect the project"
                : "Could not connect the repository",
          }}
          // What was just saved; opened again, the saved setting.
          {...(outcome
            ? {
                selfService: !gitlab && selfService,
                directory: serversFolder || DEFAULT_SELF_SERVICE_FOLDER,
                policyFile: location.path?.split("/").pop() ?? "appa.toml",
              }
            : {})}
        />
      ) : null}
    </StandardDialog>
  );
}

// ===================== Internals =====================

type Step = "provider" | "start" | "selfService" | "app" | "repo" | "connect";
type AppMode = "fork" | "pick" | "create";
type Origin = "fresh" | "existing";
type RepositoryStatus =
  | "checking"
  | "current"
  | "template"
  | "empty"
  | "policy"
  | "other"
  | "unreachable"
  | "missing"
  | "app_error"
  | "failed";

/** What setup will do with an existing repository, once it has looked it up. */
function RepositoryNotice({
  repo,
  path,
  folder,
  status,
  validations,
  error,
  manageUrl,
  gitlab = false,
}: {
  repo: string;
  path: string;
  folder: string;
  status: RepositoryStatus;
  validations: boolean | null;
  error?: string;
  manageUrl: string | null;
  gitlab?: boolean;
}) {
  if (status === "checking")
    return (
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <LoaderCircle className="size-3 animate-spin" />
        <span>Looking for the policy…</span>
      </p>
    );
  if (status === "missing")
    return (
      <InlineNotice variant="error" aria-live="polite">
        <AlertTriangle aria-hidden />
        <InlineNoticeBody>
          <span className="font-medium">
            {gitlab ? "Project not found" : "Repository not found"}
          </span>
          <InlineNoticeText>
            {gitlab
              ? `${repo} may have been deleted or renamed, or the token lost access. Pick another project.`
              : `${repo} may have been deleted or renamed, or the App lost access. Pick another repository.`}
          </InlineNoticeText>
        </InlineNoticeBody>
        {manageUrl ? (
          <NoticeLink href={manageUrl}>Change access</NoticeLink>
        ) : null}
      </InlineNotice>
    );
  if (status === "unreachable" || status === "app_error" || status === "failed")
    return (
      <InlineNotice variant="error" aria-live="polite">
        <AlertTriangle aria-hidden />
        <InlineNoticeBody>
          <span className="font-medium">
            {status === "app_error"
              ? gitlab
                ? "The token can't sign in"
                : "The App can't sign in"
              : status === "unreachable"
                ? "No access"
                : "Couldn't check it"}
          </span>
          <InlineNoticeText>
            {status === "app_error"
              ? gitlab
                ? "It may be revoked or expired. Change it above."
                : "It may be uninstalled on GitHub. Change it above."
              : status === "unreachable"
                ? gitlab
                  ? "The token can't read this project."
                  : "The selected App can't read this repository."
                : (error ?? "Try again in a moment.")}
          </InlineNoticeText>
        </InlineNoticeBody>
        {status === "unreachable" && manageUrl ? (
          <NoticeLink href={manageUrl}>Change access</NoticeLink>
        ) : null}
      </InlineNotice>
    );
  const usable = USABLE.has(status);
  return (
    <div className="space-y-2" aria-live="polite">
      {/* The repository already syncing needs no note; only a warning. */}
      {status !== "current" && (
        <InlineNotice variant={usable ? "success" : "warning"}>
          {usable ? <Check aria-hidden /> : <AlertTriangle aria-hidden />}
          <span className="font-medium">
            {status === "template"
              ? "OpenAPPA template"
              : status === "empty"
                ? gitlab
                  ? "Empty project"
                  : "Empty repository"
                : status === "policy"
                  ? `Found ${path}`
                  : `No ${path}`}
          </span>
          <InlineNoticeText className="flex-1">
            {status === "template"
              ? "Setup copies your current policy and the files it reads into it."
              : status === "empty"
                ? "Setup adds the OpenAPPA files, your current policy and the files it reads."
                : status === "policy"
                  ? `Setup opens a ${gitlab ? "merge" : "pull"} request that puts your current policy and the files it reads in place of it. Your current policy stays active until it merges.`
                  : `Pick another ${gitlab ? "project" : "repository"}, or set the policy's location under Advanced.`}
          </InlineNoticeText>
        </InlineNotice>
      )}
      {(status === "policy" || status === "current") &&
      validations === false ? (
        <InlineNotice variant="warning">
          <AlertTriangle aria-hidden />
          <span className="font-medium">No {folder}/ folder</span>
          <InlineNoticeText className="flex-1">
            Validations run once you add .appa files to it.
          </InlineNoticeText>
          <NoticeLink href={VALIDATION_GUIDE_URL}>About validations</NoticeLink>
        </InlineNotice>
      ) : null}
    </div>
  );
}

/** The App the repository list comes from, with a way back to change it. */
function SelectedAppBar({
  provider,
  name,
  url,
  icon,
  account,
  onChange,
}: {
  provider: GitProvider;
  name: string;
  /** The App's or token's page on its host; the name links there. */
  url?: string | null;
  icon: string | null;
  account: string | null;
  onChange: () => void;
}) {
  return (
    <div className="flex items-center gap-2 rounded-md border bg-muted/30 px-2.5 py-1.5 text-xs">
      <RuntimeCredentialIcon
        icon={icon ?? "logo:github"}
        className="size-3.5"
        size={14}
      />
      {url ? (
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          className="min-w-0 truncate font-medium underline-offset-4 hover:underline"
        >
          {name}
        </a>
      ) : (
        <span className="min-w-0 truncate font-medium">{name}</span>
      )}
      {account ? <AccountChip account={account} provider={provider} /> : null}
      <Button
        type="button"
        variant="link"
        size="xs"
        className="ml-auto h-auto px-0 text-xs text-muted-foreground"
        onClick={onChange}
      >
        <span>Change</span>
      </Button>
    </div>
  );
}

/** A trailing "Docs" link for a field description; hidden when docs are. */
function DocsLink({ href }: { href: string | null }) {
  if (!href) return null;
  return (
    <>
      {" "}
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        className="inline-flex items-center gap-0.5 font-medium text-foreground underline-offset-4 hover:underline"
      >
        <span>Docs</span>
        <ExternalLink className="size-3" aria-hidden />
      </a>
    </>
  );
}

function NoticeLink({
  href,
  children,
}: {
  href: string;
  children: React.ReactNode;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      data-slot="inline-notice-action"
      className="ml-auto inline-flex shrink-0 items-center gap-0.5 font-medium underline-offset-4 hover:underline"
    >
      <span>{children}</span>
      <ExternalLink className="size-3" aria-hidden />
    </a>
  );
}

/** A repository row: owner dimmed, name bold, a lock when private. */
function MissingRepositoryOption({ repo }: { repo: string }) {
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      <AlertTriangle
        className="size-3.5 shrink-0 text-destructive"
        aria-hidden
      />
      <span className="truncate text-muted-foreground line-through">
        {repo}
      </span>
      <Badge
        size="xs"
        variant="destructive"
        className="h-4 shrink-0 font-normal"
      >
        Not found
      </Badge>
    </span>
  );
}

function RepositoryOption({
  repository,
  compact = false,
}: {
  repository: {
    fullName: string;
    private: boolean;
    description: string | null;
    template: boolean;
  };
  compact?: boolean;
}) {
  // GitLab nests groups: the name is the last segment, the rest its group.
  const slash = repository.fullName.lastIndexOf("/");
  const owner = repository.fullName.slice(0, slash);
  const name = repository.fullName.slice(slash + 1);
  const Icon = repository.private ? Lock : BookMarked;
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate">
            <span className="text-muted-foreground">{owner}/</span>
            <span className="font-medium">{name}</span>
          </span>
          {repository.template ? (
            <Badge
              size="xs"
              variant="secondary"
              className="h-4 shrink-0 font-normal"
            >
              Template
            </Badge>
          ) : null}
        </span>
        {!compact && repository.description ? (
          <span className="block truncate text-xs text-muted-foreground">
            {repository.description}
          </span>
        ) : null}
      </span>
    </span>
  );
}

/**
 * Where an installed App's repositories are chosen on GitHub: the first
 * step opens that page when its address is known.
 */
function RepositoryAccessPath({ manageUrl }: { manageUrl: string | null }) {
  return (
    <ClickPath
      steps={[
        manageUrl
          ? {
              key: "access",
              label: (
                <a
                  href={manageUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-0.5 font-medium text-foreground underline-offset-4 hover:underline"
                >
                  <span>Repository access</span>
                  <ExternalLink className="size-3" aria-hidden />
                </a>
              ),
            }
          : "Repository access",
        "Select repositories",
        "Save",
      ]}
    />
  );
}

// GitHub's manifest cannot set a logo, so the admin uploads it on the App's page.
function AppLogoTip({ settingsUrl }: { settingsUrl: string }) {
  return (
    <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      <span>Optional: give the App the OpenAPPA logo.</span>
      <a
        className="font-medium text-foreground underline-offset-4 hover:underline"
        href={APP_LOGO_PATH}
        download="openappa-github-app-logo.png"
      >
        Download logo
      </a>
      <a
        className="inline-flex items-center gap-1 font-medium text-foreground underline-offset-4 hover:underline"
        href={settingsUrl}
        target="_blank"
        rel="noreferrer"
      >
        Open App settings
        <ExternalLink className="size-3" />
      </a>
    </p>
  );
}

function headerFor(params: {
  /** The selected App's name, once there is one. */
  githubApp: string | null;
  editing: boolean;
  step: Step;
  origin: Origin | null;
  mode: AppMode;
  appName: string;
  dotCom: boolean;
  gitlab: boolean;
}) {
  if (params.step === "connect")
    return {
      title: "Finish setup",
      description: "What is in place, and what still waits for you.",
    };
  if (params.step === "provider")
    return {
      title: "Set up Git sync",
      description: `GitHub or GitLab. ${params.appName} only gets access to the one policy repository.`,
    };
  if (params.gitlab) {
    if (params.step === "app")
      return {
        title: "Choose a GitLab token",
        description:
          "It needs the api scope on the policy project. A project or group token is best.",
      };
    if (params.editing && params.step === "repo")
      return {
        title: "Edit Git sync",
        description: "Change the project or how it syncs.",
      };
    if (params.step === "repo")
      return {
        title: "Choose the policy project",
        description: "Create a private one, or use one you have.",
      };
    return {
      title: "Choose the policy project",
      description: "Create a private one, or use one you have.",
    };
  }
  if (params.step === "start")
    return params.origin === "fresh"
      ? {
          title: "Start a policy repository",
          description: params.dotCom
            ? "GitHub creates a private copy of the OpenAPPA template."
            : `Once it is connected, ${params.appName} adds the OpenAPPA files.`,
        }
      : {
          title: "Set up Git sync",
          description: `Where should your policy live? ${params.appName} only ever gets access to that one repository.`,
        };
  if (params.step === "selfService")
    return {
      title: "MCP Guardrails Self-Service",
      description:
        "Optional: let MCP owners manage their MCP servers' Guardrails.",
    };
  if (params.step === "app") {
    if (params.mode === "fork")
      return {
        title: "Connect a GitHub App",
        description: `${params.appName} reads and proposes policy changes through a GitHub App.`,
      };
    if (params.mode === "pick")
      return {
        title: "Choose a GitHub App",
        description: "Next, pick the policy repository it can see.",
      };
    return {
      title: "Create a GitHub App",
      description: `${params.appName} uses it to read your policy repository and to open pull requests for policy changes made here. GitHub creates it for you, with no IDs or keys to copy.`,
    };
  }
  if (params.editing && params.step === "repo")
    return {
      title: "Edit Git sync",
      description: "Change the repository or how it syncs.",
    };
  if (params.step === "repo")
    return {
      title: "Choose the policy repository",
      description: `From the repositories the ${params.githubApp ? `${params.githubApp} App` : "GitHub App"} can see.`,
    };
  return {
    title: "Connecting the repository",
    description: "This takes a few seconds.",
  };
}

const GITHUB_STEPS: { id: Step; label: string }[] = [
  { id: "provider", label: "Host" },
  { id: "start", label: "Start" },
  { id: "app", label: "GitHub App" },
  { id: "selfService", label: "Self-service" },
  { id: "repo", label: "Repository" },
  { id: "connect", label: "Finish" },
];
const GITLAB_STEPS: { id: Step; label: string }[] = [
  { id: "provider", label: "Host" },
  { id: "app", label: "Token" },
  { id: "repo", label: "Project" },
  { id: "connect", label: "Finish" },
];
const PERSONAL = "__personal__";
/** GitLab project names: letters, digits, and `_ . -`, starting with one of the first two. */
const PROJECT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/;

const TEMPLATE = { owner: "archestra-ai", name: "openappa-config" };
const DOT_COM_API = "https://api.github.com";
/** The tab Guardrails works with GitHub in. */
export const GITHUB_WINDOW = "openappa-github-app";
const FRESH_NAME = "openappa-policy";
const USABLE = new Set<RepositoryStatus>([
  "template",
  "empty",
  "policy",
  "current",
]);

const DEFAULT_VALIDATIONS = "traces";
/** How often a sync checks the branch, as the API names it. */
type SyncInterval =
  archestraApiTypes.ConfigureAppaGithubSyncData["body"]["interval"];
/** A merge on the host applies within minutes, with no webhook. */
export const DEFAULT_SYNC_INTERVAL: SyncInterval = "15m";
export const SYNC_INTERVAL_LABELS: Record<SyncInterval, string> = {
  "5m": "Every 5 minutes",
  "15m": "Every 15 minutes",
  "1h": "Every hour",
  "1d": "Once a day",
};

/** How often the policy syncs, picked like the limits' reset period. */
export function SyncScheduleSelect({
  id,
  value,
  onValueChange,
}: {
  id: string;
  value: SyncInterval;
  onValueChange: (value: SyncInterval) => void;
}) {
  return (
    <Select
      value={value}
      onValueChange={(next) => onValueChange(next as SyncInterval)}
    >
      <SelectTrigger id={id} className="w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectContent position="popper">
        {(Object.keys(SYNC_INTERVAL_LABELS) as SyncInterval[]).map((option) => (
          <SelectItem key={option} value={option}>
            {SYNC_INTERVAL_LABELS[option]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

type EditedSource = {
  provider: GitProvider;
  /** The GitHub App or GitLab token the source reads with. */
  credentialId: string;
  repo: string;
  ref: string | null;
  path: string;
  interval: SyncInterval;
  /** Empty when validations are off; they then default to traces here. */
  validationDirectory: string;
  /** The host's web address, e.g. https://github.com. */
  webUrl: string;
  /** Whether the servers' editors change their own rules through this source. */
  selfService: boolean;
  /** The folder beside the policy file that holds each server's rules file. */
  selfServiceDirectory: string;
  /** Whether the App merges each server's rules pull request once its check passes. */
  selfServiceAutoMerge: boolean;
};
const VALIDATION_GUIDE_URL = "https://www.openappa.com/validation";
const DIRECTORY_PATH = /^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/;
const DEFAULT_SELF_SERVICE_FOLDER = "mcp";
/** A folder beside the policy file: no `.` or `..` segment, no slash at either end. */
const SELF_SERVICE_FOLDER =
  /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)*$/;
const POLICY_PATH = /^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*\.toml$/;

const APP_LOGO_PATH = "/openappa/github-app-logo.png";

/** GitHub's install page: the App gets the policy repository and no other. */
const INSTALL_PATH = [
  "Only select repositories",
  "Select repositories",
  { key: "repository", label: "your policy repository" },
  "Install",
];
/** GitHub's new repository page, opened with the owner, name and Private set. */
const NEW_REPOSITORY_PATH = ["Private", "Create repository"];
const EMPTY_REPOSITORY_PATH = [
  "Private",
  { key: "empty", label: "no README or other files" },
  "Create repository",
];
