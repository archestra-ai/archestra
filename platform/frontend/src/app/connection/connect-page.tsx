"use client";

// The Connect page.
// The connect band below the hero carries the instruction as its heading,
// with one marker and one accent, so it reads as the next thing to do.
// A split hero, then a full-width connect band. Hero left: the headline and
// the agent picker (featured apps plus one "Other agents" tile that becomes
// the picked app, in place; with 1 to 3 tiles they sit in one row, centered
// in the picker area, unboxed). Hero right: a compact profile card for the
// chosen agent: light server and skill rows, then status chips (routing,
// guardrails). A future capability (budgets, audit...) is one more entry in
// `statusChips` in ProfileCard.
// Under the hero, spanning the page: the app's way in. The installer command
// for apps with one, Claude Desktop's download, the copy prompt for other
// agents, or the manual steps themselves.

import { DocsPage, resolveMcpClientServerName } from "@archestra/shared";
import { requiredPagePermissionsMap } from "@archestra/shared/access-control";
import { enforceConnectChoices } from "@archestra/shared/connect-defaults";
import { NATIVE_SESSION_CLIENT_LABELS } from "@archestra/shared/connection-setup";
import {
  BookOpen,
  ChartColumn,
  ChevronDown,
  ChevronRight,
  Cpu,
  Gauge,
  Info,
  MoreHorizontal,
  Puzzle,
  Settings,
  ShieldCheck,
  ShieldOff,
  SlidersHorizontal,
  Wrench,
} from "lucide-react";
import {
  type ComponentProps,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { CopyButton } from "@/components/copy-button";
import Link from "@/components/link";
import { McpCatalogIcon } from "@/components/mcp-catalog-icon";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  type ConnectManifest,
  useConnectManifest,
} from "@/lib/connect-program.query";
import { useConnectedSignal } from "@/lib/connect-signal";
import { getFrontendDocsUrl } from "@/lib/docs/docs";
import dynamic from "@/lib/dynamic";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { useSearchParams } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import {
  AfterConnect,
  type AfterConnectPhase,
  type AfterConnectRun,
} from "./after-connect";
import { BrowseDialog } from "./browse-dialog";
import { ChatgptGatewaySetup } from "./chatgpt-gateway-setup";
import { ClientIcon } from "./client-icon";
import type { ConnectClient } from "./clients";
import {
  ALL_INCLUDED,
  type ConnectChoices,
  type ConnectPicks,
  DEFAULT_PICKS,
  readConnectChoices,
  readConnectPicks,
  saveConnectChoices,
} from "./connect-choices";
import type { DesktopSetupCache } from "./connect-command-panel";
import {
  type ConnectPageData,
  type ConnectPageSkill,
  type ConnectPlugin,
  type ConnectServer,
  gatewayServerName,
  type StartingTools,
  useConnectPageData,
  welcomePrompt,
} from "./connect-page-data";
import {
  AgentSearch,
  approxTokens,
  COMPACT_SCRIPT_BLOCK,
  fmt,
  nameOf,
  OneOf,
  PromptRow,
  plural,
  ScriptBlock,
  SetupNextSteps,
  sentenceNameOf,
  TextButton,
  useCopy,
} from "./connect-page-parts";
import {
  ProfileDownloadLink,
  ProgramDownloadTile,
  useProgramTarget,
} from "./connect-program-setup";
import {
  connectProgramCommand,
  connectsWithProgram,
  installAddsContext,
  offersProgramLinks,
  type ProgramTarget,
  programLink,
  programTargetOs,
} from "./connect-program.utils";
import {
  ConnectProgramButton,
  RunParts,
  RunStatusCard,
  useConnectClick,
} from "./connect-run";
import { type RunPart, runOutcome } from "./connect-run.utils";
import {
  Band,
  ChipIcon,
  Connector,
  STEP_GAP,
  StepHeading,
  StepPill,
} from "./connect-step-parts";
import {
  type ConnectedAgent,
  DisconnectLine,
  LastConnectedMark,
  NewSetupReport,
  useConnectedAgents,
} from "./connected-agents";
import { DesktopHistoryNotice } from "./desktop-history-notice";
import { GatewayLink } from "./gateway-link";
import { type IncludeChange, IncludeDialog } from "./include-dialog";
import {
  readsPrompts,
  type SetupMode,
  setupModeFor,
  useManualSteps,
} from "./manual-setup";
import { detectPlatform } from "./platform.utils";
import { useUpdateUrlParams } from "./use-update-url-params";

// The approval panel is large; the page only needs it for Claude Desktop's
// installer download, so it loads on demand.
const ConnectCommandPanel = dynamic(() =>
  import("./connect-command-panel").then((m) => m.ConnectCommandPanel),
);

type DialogKind = "servers" | "skills" | "plugins" | "include";

const MOTION_CSS = `
@keyframes connect-icon {
  0% { opacity: 0.3; transform: scale(0.78) rotate(-8deg); }
  60% { opacity: 1; transform: scale(1.07) rotate(2deg); }
  100% { opacity: 1; transform: none; }
}
.connect-icon { animation: connect-icon 0.55s cubic-bezier(0.2, 0.8, 0.2, 1) both; }
@media (prefers-reduced-motion: reduce) {
  .connect-icon { animation: none; }
}
`;

export function ConnectPage() {
  usePageTitle("Connect");
  // A gateway and plugins picked over the defaults, per agent, kept next to
  // the switches below.
  const [picks, setPicks] = useState<ConnectPicks>(DEFAULT_PICKS);
  const connected = useConnectedAgents();
  // Same access as the Usage page it links to.
  const { data: canSeeStatistics } = useHasPermissions(
    requiredPagePermissionsMap["/usage"] ?? {},
  );
  // Links (connect.md, docs) can open the page on an app. Picks are written
  // back.
  const searchParams = useSearchParams();
  const updateUrlParams = useUpdateUrlParams();
  const [pickedId, setPickedId] = useState(() => searchParams.get("clientId"));
  const [dialog, setDialog] = useState<DialogKind | null>(null);
  const includeButtonRef = useRef<HTMLButtonElement>(null);
  const data = useConnectPageData({
    pickedClientId: pickedId,
    pickedGatewayId: picks.gatewayId,
    showToolDetails: dialog === "servers",
  });
  const [focus, setFocus] = useState<string | null>(null);
  // What the user leaves out, per agent. The copied command (or prompt, for
  // generic agents) carries it, and this browser keeps it for a while
  // (connect-choices.ts).
  const [choices, setChoices] = useState<ConnectChoices>(ALL_INCLUDED);

  const skillsSorted = useMemo(
    () => [...data.skills].sort((a, b) => b.usageCount - a.usageCount),
    [data.skills],
  );

  const client =
    data.clients.find((c) => c.id === pickedId) ??
    data.clients.find((c) => c.id === data.defaultClientId) ??
    data.featuredClients[0] ??
    data.clients[0];
  const clientId = client?.id;
  useEffect(() => {
    // Tools are always included; skills, plugins and model routing can be
    // left out (Choose what to include).
    if (!clientId) return;
    setChoices(enforceConnectChoices(clientId, readConnectChoices(clientId)));
    setPicks(readConnectPicks(clientId));
  }, [clientId]);
  // Which apps the `archestra` program sets up here. Read with the rest, so
  // an app's command does not change under the reader; a failed read keeps
  // today's commands.
  const manifest = useConnectManifest({ platform: detectPlatform() });

  if (data.loading || !client || manifest.isPending) return <LoadingState />;

  const parts = data.partsFor(client);
  const routed = parts.proxy && choices.proxy;
  const servers = choices.tools ? data.servers : [];
  const tools = choices.tools ? data.totalTools : 0;
  const skills = parts.skills && data.skillsEnabled ? skillsSorted : [];
  const plugins = parts.plugins
    ? data.keptPlugins(client, picks.pluginIds)
    : [];
  const prompt = data.connectPrompt(client, choices);
  const update = (change: IncludeChange) => {
    const nextChoices = { ...choices, ...change.choices };
    const nextPicks = { ...picks, ...change.picks };
    setChoices(nextChoices);
    setPicks(nextPicks);
    saveConnectChoices(client.id, nextChoices, nextPicks);
  };

  const setup = setupModeFor(client);
  const step = currentStep(client, setup, routed);

  const pick = (id: string) => {
    setPickedId(id);
    // Manual steps bookmark a provider; providers vary per app.
    updateUrlParams({ clientId: id, mode: null, providerId: null });
  };

  return (
    <div className="relative w-full overflow-hidden text-foreground">
      <style>{MOTION_CSS}</style>
      <DotField />

      {/* The layout follows the room left by the sidebar, not the window. */}
      <div className="@container relative mx-auto w-full max-w-7xl px-6 pt-10 pb-16 md:px-10 lg:px-14 lg:pt-12">
        {(data.canManage || canSeeStatistics) && (
          <div className="absolute top-4 right-6 flex gap-2 md:right-10 lg:right-14">
            {canSeeStatistics && (
              <Button
                asChild
                variant="outline"
                size="sm"
                className="shadow-xs dark:bg-background"
              >
                <Link href="/usage?timeframe=30d&metric=sessions&group=agent&split=person&chart=bars&view=summary&columns=split&sort=total&direction=desc&rows=15">
                  <ChartColumn />
                  Statistics
                </Link>
              </Button>
            )}
            {data.canManage && (
              <Button
                asChild
                variant="outline"
                size="sm"
                className="shadow-xs dark:bg-background"
              >
                <Link href="/settings/connection">
                  <Settings />
                  Settings
                </Link>
              </Button>
            )}
          </div>
        )}

        <header className="mx-auto max-w-3xl pt-4 text-center">
          <h1 className="text-4xl leading-[1.05] font-semibold tracking-tighter text-balance md:text-5xl">
            Connect your agent to {data.appName}
          </h1>
          <p className="mx-auto mt-3 max-w-[40rem] text-sm leading-relaxed text-muted-foreground">
            The MCP servers and skills your organization runs for itself, now
            usable in your agent of choice.
          </p>
        </header>

        {/* One column, top to bottom: pick, what it gets, connect. A thin line
            runs down from the picked tile through both steps. */}
        <div className="relative mt-6">
          <div className="flex items-end justify-between gap-3">
            <h2 className="text-sm font-semibold">
              {tileCount(data) === 1 ? "Your agent" : "Pick your agent"}
            </h2>
            <DisconnectLine
              data={data}
              picked={client}
              agents={connected.agents}
            />
          </div>
          <AgentTiles
            data={data}
            selected={client}
            lastConnected={connected.lastConnected}
            onPick={pick}
          />

          <div aria-hidden style={{ height: STEP_GAP }} />
          <ProfileCard
            data={data}
            client={client}
            servers={servers}
            tools={tools}
            skills={skills}
            skillsOff={parts.skills && !choices.skills}
            plugins={plugins}
            pluginsOff={
              parts.plugins && (!choices.plugins || plugins.length === 0)
            }
            routed={routed}
            choices={choices}
            onOpen={(d, item) => {
              setFocus(item ?? null);
              setDialog(d);
            }}
            includeButtonRef={includeButtonRef}
          />

          <Connector />
          <ConnectArea
            data={data}
            client={client}
            setup={setup}
            step={step}
            choices={choices}
            picks={picks}
            prompt={prompt}
            manifest={manifest.data ?? null}
            onChooseWhatToInclude={() => setDialog("include")}
          />
        </div>
      </div>

      <BrowseDialog
        open={
          dialog === "servers" || dialog === "skills" || dialog === "plugins"
        }
        tab={dialog === "skills" || dialog === "plugins" ? dialog : "servers"}
        focus={focus}
        onTab={(t) => setDialog(t)}
        onOpenChange={(v) => !v && setDialog(null)}
        data={data}
        client={client}
        choices={choices}
      />
      <IncludeDialog
        open={dialog === "include"}
        onOpenChange={(v) => !v && setDialog(null)}
        data={data}
        client={client}
        choices={choices}
        picks={picks}
        onChange={update}
        // The setup card's note opens it too, and goes when the LLM proxy is
        // turned off there; the card's own control then takes the focus back.
        fallbackFocus={includeButtonRef}
      />
    </div>
  );
}

// === Background ===

function DotField() {
  // Fades out down the page, and clears behind the headline and picker so
  // the dots never sit under text. Dark mode's border is too faint to see,
  // so its dots use the muted text color, kept low.
  const mask = [
    "radial-gradient(ellipse 45% 55% at 50% 30%, transparent 35%, black 80%)",
    "linear-gradient(to bottom, black 0%, black 45%, transparent 100%)",
  ].join(", ");
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-x-0 top-0 h-[760px] opacity-50 [--dot:var(--border)] dark:opacity-20 dark:[--dot:var(--muted-foreground)]"
      style={{
        backgroundImage:
          "radial-gradient(circle, var(--dot) 1.1px, transparent 1.4px)",
        backgroundSize: "26px 26px",
        maskImage: mask,
        maskComposite: "intersect",
        WebkitMaskImage: mask,
        WebkitMaskComposite: "source-in",
      }}
    />
  );
}

// === Agent picker: the one place to pick ===

// Up to this many tiles sit in one centered row instead of the grid.
const ROW_MAX = 3;

/** Agents offered behind the overflow tile. */
function hasOtherAgents(data: ConnectPageData) {
  const featuredIds = new Set(data.featuredClients.map((c) => c.id));
  return data.clients.some(
    (c) =>
      !featuredIds.has(c.id) && (c.id !== "generic" || data.hasClientOrder),
  );
}

function tileCount(data: ConnectPageData) {
  return data.featuredClients.length + (hasOtherAgents(data) ? 1 : 0);
}

function AgentTiles({
  data,
  selected,
  lastConnected,
  onPick,
}: {
  data: ConnectPageData;
  selected: ConnectClient;
  lastConnected: ConnectedAgent | null;
  onPick: (id: string) => void;
}) {
  const markFor = (id: string) =>
    lastConnected?.clientId === id ? (
      <LastConnectedMark agent={lastConnected} />
    ) : undefined;
  // The tiles stay on one line: featured apps that don't fit fold into the
  // "Other agents" tile, starting from the right.
  const ref = useRef<HTMLDivElement>(null);
  const fits = useTilesThatFit(ref);
  const all = data.featuredClients.length + (hasOtherAgents(data) ? 1 : 0);
  const tiled =
    fits === null || all <= fits
      ? data.featuredClients
      : data.featuredClients.slice(0, Math.max(fits - 1, 0));
  const tiledIds = new Set(tiled.map((c) => c.id));
  // Generic client and every agent without a tile live behind the one tile,
  // which then shows the app you picked there.
  const otherPicked = tiledIds.has(selected.id) ? null : selected;
  const showOther =
    tiled.length < data.featuredClients.length ||
    hasOtherAgents(data) ||
    !!otherPicked;
  const count = tiled.length + (showOther ? 1 : 0);
  // An admin limit of 1 to 3 agents: fixed-width tiles, a little roomier,
  // centered. More share the full width.
  const row = count <= ROW_MAX;
  const iconSize = row ? 40 : 36;
  return (
    <div
      ref={ref}
      className={cn(
        "mt-3 flex justify-center gap-2.5",
        row ? "[&>*]:w-36" : "[&>*]:max-w-44 [&>*]:flex-1 [&>*]:basis-24",
      )}
    >
      {tiled.map((c) => (
        <Tile
          key={c.id}
          roomy={row}
          active={c.id === selected.id}
          onClick={() => onPick(c.id)}
          icon={<ClientIcon client={c} size={iconSize} />}
          label={c.label}
          marker={markFor(c.id)}
          guardrailsSupported={GUARDRAILS_NATIVE.has(c.id)}
        />
      ))}
      {showOther && (
        <AgentSearch
          data={data}
          tiled={tiled}
          selectedId={selected.id}
          lastConnectedId={lastConnected?.clientId}
          onPick={onPick}
        >
          <Tile
            roomy={row}
            active={!!otherPicked}
            marker={otherPicked ? markFor(otherPicked.id) : undefined}
            guardrailsSupported={
              !!otherPicked && GUARDRAILS_NATIVE.has(otherPicked.id)
            }
            aria-label={
              otherPicked
                ? `${otherPicked.label}, change agent`
                : "Other agents"
            }
            icon={
              otherPicked ? (
                <span key={otherPicked.id} className="connect-icon">
                  <ClientIcon client={otherPicked} size={iconSize} />
                </span>
              ) : (
                <span
                  className="flex items-center justify-center rounded-lg border border-dashed text-muted-foreground"
                  style={{ width: iconSize, height: iconSize }}
                >
                  <MoreHorizontal className="size-4" />
                </span>
              )
            }
            // The chevron says this tile reopens the list, picked or not.
            label={
              <>
                {otherPicked ? otherPicked.label : "Other agents"}
                <ChevronDown className="ml-0.5 inline size-3 align-[-2px] opacity-60" />
              </>
            }
          />
        </AgentSearch>
      )}
    </div>
  );
}

// A tile's narrowest width (basis-24) and the gap between tiles (gap-2.5).
const TILE_MIN = 96;
const TILE_GAP = 10;

/** How many tiles fit on one line of the picker; null until measured. */
function useTilesThatFit(ref: RefObject<HTMLDivElement | null>) {
  const [fits, setFits] = useState<number | null>(null);
  useLayoutEffect(() => {
    const row = ref.current;
    if (!row) return;
    // No width yet (or no layout, as in tests): show every tile.
    const measure = () =>
      setFits(
        row.clientWidth
          ? Math.max(
              1,
              Math.floor((row.clientWidth + TILE_GAP) / (TILE_MIN + TILE_GAP)),
            )
          : null,
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    return () => observer.disconnect();
  }, [ref]);
  return fits;
}

function Tile({
  roomy,
  active,
  icon,
  label,
  sub,
  marker,
  guardrailsSupported,
  onClick,
  ...rest
}: {
  active: boolean;
  icon: ReactNode;
  label: ReactNode;
  /** Pinned to the tile's top-right corner, e.g. the last connected mark. */
  marker?: ReactNode;
  guardrailsSupported?: boolean;
  /** One small line under the label, shown in full. */
  sub?: string;
  roomy?: boolean;
  onClick?: () => void;
} & ComponentProps<"button">) {
  return (
    <UnstyledButton
      type="button"
      onClick={onClick}
      aria-pressed={active}
      aria-label={typeof label === "string" ? label : undefined}
      aria-description={
        [
          guardrailsSupported ? "Supports LLM proxy guardrails" : null,
          marker ? "Last connected" : null,
        ]
          .filter(Boolean)
          .join(". ") || undefined
      }
      {...rest}
      className={cn(
        "relative flex min-w-24 flex-col items-center justify-center gap-2 rounded-xl border bg-card px-2 text-xs transition-[border-color,background-color,color] duration-200 hover:border-foreground/30 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        roomy ? "pt-4 pb-3" : "pt-3.5 pb-3",
        active
          ? // The muted tint is layered over the card fill, so the page's
            // dots never show through a selected tile.
            "border-primary bg-linear-to-b from-muted/40 to-muted/40 font-semibold text-foreground ring-1 ring-inset ring-primary"
          : "text-muted-foreground hover:bg-linear-to-b hover:from-muted/50 hover:to-muted/50 hover:text-foreground",
      )}
    >
      {/* Stack status marks in a 20px column at top-1.5 right-1.5 (guardrails
          above last-connected); min-w-24 keeps the column to the right of the
          centered 36px logo and above the label. */}
      {(marker || guardrailsSupported) && (
        <span className="absolute top-1.5 right-1.5 flex flex-col items-center gap-0.5">
          {guardrailsSupported && (
            <Tooltip>
              <TooltipTrigger asChild>
                <span
                  role="img"
                  aria-label="Supports LLM proxy guardrails"
                  className="grid size-5 place-items-center"
                >
                  <ShieldCheck className="size-3.5" />
                </span>
              </TooltipTrigger>
              <TooltipContent className="max-w-60">
                <span>
                  Supports LLM proxy guardrails out of the box. Enforcement
                  depends on your organization&apos;s settings.
                </span>
              </TooltipContent>
            </Tooltip>
          )}
          {marker}
        </span>
      )}
      {icon}
      {/* Labels wrap to two lines rather than truncate. */}
      <span className="line-clamp-2 w-full text-center leading-tight break-words">
        {label}
      </span>
      {sub && (
        <span className="-mt-1 w-full text-center text-xs leading-tight font-normal text-muted-foreground">
          {sub}
        </span>
      )}
    </UnstyledButton>
  );
}

// === Between the steps ===

// === Connect area: the command, download, prompt or manual steps ===

function ConnectArea({
  data,
  client,
  setup,
  step,
  choices,
  picks,
  prompt,
  manifest,
  onChooseWhatToInclude,
}: {
  data: ConnectPageData;
  client: ConnectClient;
  setup: SetupMode;
  step: string;
  choices: ConnectChoices;
  picks: ConnectPicks;
  /** The generic prompt; null when every part is left out. */
  prompt: string | null;
  /** What the deployment tells the `archestra` program; null without it. */
  manifest: ConnectManifest | null;
  /** Opens Choose what to include, for a note that names it. */
  onChooseWhatToInclude: () => void;
}) {
  const { copied, copy: copyText } = useCopy();
  const [origin, setOrigin] = useState("");
  useEffect(() => setOrigin(window.location.origin), []);
  // The page's OS, so the plugins it shows are the ones this command installs.
  const { windows, setWindows } = data;
  const [chatgptWeb, setChatgptWeb] = useState(false);
  const webPlugin = client.id === "chatgpt" && chatgptWeb;
  const manual = setup === "manual" || webPlugin;
  const script = setup === "script" && !webPlugin;
  const download = setup === "download";
  // An app the `archestra` program sets up gets its command instead of the
  // installer's (design §9.6), when the program accepts the page's address.
  // The command names this deployment by the host of the page's address:
  // the program finds a deployment it has by that. The page runs only in a
  // browser, so its address is known from the first render, and the command
  // does not change under the reader.
  const program =
    script &&
    connectsWithProgram({
      manifest,
      clientId: client.id,
      origin: window.location.origin,
    });
  const launchCommand = program
    ? (manifest?.apps.find((app) => app.id === client.id)?.command ?? null)
    : null;
  // The download is for this browser's system until the person picks another.
  const [programTarget, setProgramTarget, processorKnown] = useProgramTarget();
  // A Mac gets the app where the deployment serves it, else the program file.
  const appTargets = manifest?.appTargets ?? [];
  const programOs = programTargetOs(programTarget);
  // Where the program's `archestra://` links work (on macOS, only where the
  // deployment serves the app), one button connects: the program on this
  // computer takes the click, or the page downloads it, and its first run
  // connects. The command is the card's
  // other way, as the terminal setup is Claude Desktop's.
  const browserSystem = detectPlatform();
  const oneButton =
    program && offersProgramLinks({ manifest, platform: browserSystem });
  // The click's download is for this browser's own system: its link opens
  // only here. A pick of this system in the download card is the click's too.
  const [clickTarget, setClickTarget] = useProgramTarget();
  const pickProgramTarget = (target: ProgramTarget) => {
    setProgramTarget(target);
    if (programTargetOs(target) === browserSystem) setClickTarget(target);
  };
  // What this page downloaded last, by the download card or by the click.
  const [downloaded, setDownloaded] = useState<ProgramTarget | null>(null);
  // The person prefers a terminal to the one button: the card is the
  // command's.
  const [programTerminal, setProgramTerminal] = useState(false);
  const commandShown = !oneButton || programTerminal;
  // The person installs the CLI with a command in the download card. The
  // setup card follows that choice: its command is the CLI's next step. Its
  // own switch leaves the download card as it is. Back to the app, the setup
  // card is again as the person last picked it.
  const [programCli, setProgramCli] = useState(false);
  const pickedTerminal = useRef(false);
  const pickProgramTerminal = (terminal: boolean) => {
    pickedTerminal.current = terminal;
    setProgramTerminal(terminal);
  };
  const pickProgramCli = (cli: boolean) => {
    setProgramCli(cli);
    setProgramTerminal(cli || pickedTerminal.current);
  };
  useEffect(() => {
    if (program) setWindows(programOs === "windows");
  }, [program, programOs, setWindows]);
  const command = program
    ? connectProgramCommand(client.id, window.location.host)
    : script
      ? data.installerCommand(client, choices, windows, picks)
      : null;
  // Both modes keep the terminal's footprint, just like Claude Desktop.
  const chatgptCommand =
    client.id === "chatgpt"
      ? data.installerCommand(client, choices, windows, picks)
      : null;
  // What the box shows and the button copies.
  const text = script ? command : prompt;
  const keptPlugins = data.keptPlugins(client, picks.pluginIds);
  // Keeping none of the plugins is leaving plugins out.
  const leftOutParts = (
    Object.keys(choices) as (keyof ConnectChoices)[]
  ).filter(
    (part) =>
      !choices[part] ||
      (part === "plugins" &&
        data.partsFor(client).plugins &&
        keptPlugins.length === 0),
  );

  const serverName = gatewayServerName({
    client,
    gateway: data.gateway,
    appName: data.appName,
    tools: choices.tools && data.partsFor(client).tools,
  });
  // After copying: the status card under the band. A changed pick or choice
  // sends it back to idle, except once connected: the connected card stays
  // through other choices for the same agent and shows only while that agent
  // is selected.
  const setupKey = [
    client.id,
    script,
    program,
    manual,
    download,
    ...leftOutParts,
    data.gateway?.id,
    serverName,
    ...keptPlugins.map((p) => p.id),
  ].join();
  const [run, setRun] = useState<AfterConnectRun>({
    phase: "idle",
    key: setupKey,
    client,
    script,
    program,
    serverName,
  });
  const phase =
    (run.phase === "connected" && run.client.id === client.id) ||
    run.key === setupKey
      ? run.phase
      : "idle";
  // The agent whose subscription card is open. The card opens by itself once
  // that agent is connected here, and from its link at any time, apart from
  // the prompt card.
  const [offerFor, setOfferFor] = useState<string | null>(null);
  /** `fromRun`: the one button's connect, with the parts it reported. */
  const setPhase = (
    next: AfterConnectPhase,
    fromRun?: { parts?: RunPart[]; signedIn?: boolean },
  ) => {
    setRun({
      phase: next,
      key: setupKey,
      client,
      script,
      program,
      serverName,
      ...(fromRun
        ? { fromRun: true, parts: fromRun.parts, signedIn: fromRun.signedIn }
        : {}),
    });
    if (next === "connected" || next === "finish") setOfferFor(client.id);
  };
  // The one button: the setup's choices go with the click's run.
  const signInExpected = choices.tools && data.partsFor(client).tools;
  const connectClick = useConnectClick({
    key: setupKey,
    clientId: client.id,
    platform: browserSystem,
    choices: {
      gateway: choices.tools ? data.gateway?.id : undefined,
      plugins:
        picks.pluginIds === null ? undefined : keptPlugins.map((p) => p.slug),
      // A part the deployment does not offer this app is left out too: the
      // server compares these with a setup the program kept, which lacks it.
      exclude: [
        ...leftOutParts,
        ...(["tools", "proxy", "skills", "plugins"] as const).filter(
          (part) =>
            !data.partsFor(client)[part] && !leftOutParts.includes(part),
        ),
      ],
    },
    target: clickTarget,
    appTargets,
    downloadedByCard: downloaded !== null,
    onTaken: () => setPhase("run", {}),
    onDownloaded: () => setDownloaded(clickTarget),
  });
  const clickRun = connectClick.run;
  const clickOutcome = clickRun
    ? runOutcome(clickRun, connectClick.checkedAt || Date.now())
    : null;
  // The download card's link names the click's run while nothing took it.
  const waitingRun =
    clickRun?.state === "waiting" ? connectClick.click?.runId : undefined;
  // Once the program took the click's run, its status says what happens.
  const clickTaken =
    !!clickRun && clickRun.state !== "waiting" && clickRun.state !== "expired";
  // A connect that ended set up and signed in shows the connected card.
  useEffect(() => {
    if (phase === "run" && clickOutcome === "connected")
      setPhase("connected", {
        parts: clickRun?.result?.parts,
        signedIn: clickRun?.result?.signIn?.state === "done",
      });
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- once, when the outcome turns connected
  }, [phase, clickOutcome]);
  // Only a copied prompt or command starts it: Manual setup and Claude
  // Desktop's download have nothing to copy.
  const startWaiting = () => {
    if (manual || download || !text) return;
    setPhase("waiting");
  };
  const textCopied = startWaiting;
  // Claude Desktop's setup has no approval page to wait for. Its download, or
  // its copied terminal command, goes straight to the starter prompt.
  const startFinishing = () => setPhase("finish");
  // Desktop in third-party mode cannot install extensions: terminal setup.
  const [desktopTerminal, setDesktopTerminal] = useState(false);
  // Whether Desktop's setup routes its models, as the download panel reports
  // it. Unknown until the panel knows, when the user's choice decides.
  const [desktopRouted, setDesktopRouted] = useState<boolean | null>(null);
  // The installer runs on the computer that downloads it, so installer mode
  // uses this computer's OS; only the terminal command can be for another.
  useEffect(() => {
    if (download && !desktopTerminal)
      setWindows(detectPlatform() === "windows");
  }, [download, desktopTerminal, setWindows]);
  // A changed OS can remount the panel (its plugins differ); its setups stay.
  const desktopSetups = useRef<DesktopSetupCache>({
    byKey: new Map(),
    requestedAt: new Map(),
    pending: new Map(),
  });
  // The connector Desktop lists for the gateway, by the name setup registers.
  const connector =
    download && choices.tools && data.partsFor(client).tools && data.gateway
      ? resolveMcpClientServerName({
          gatewayName: data.gateway.name,
          appName: data.appName,
          isPersonalGateway: data.gateway.isPersonalGateway,
        })
      : null;
  const connectorUrl =
    connector && data.gateway
      ? `${data.baseUrl}/mcp/${data.gateway.slug}`
      : null;
  // Desktop leaves Claude.ai only when the LLM proxy routes its models.
  const desktopProxied =
    choices.proxy && !!data.partsFor(client).proxy && desktopRouted !== false;
  useConnectedSignal(phase === "waiting", () => setPhase("connected"));

  const copy = async () => {
    if (text && (await copyText(text))) textCopied();
  };

  const band = (
    <Band busy={data.revalidating} dim={phase === "connected"}>
      <div className="flex min-h-9 flex-wrap items-center justify-between gap-3">
        {download ? (
          <OneOf shown={desktopTerminal ? 1 : 0}>
            <StepHeading step={step} />
            <StepHeading step="Run the command in your terminal" />
          </OneOf>
        ) : client.id === "chatgpt" ? (
          <OneOf shown={webPlugin ? 1 : 0}>
            <StepHeading step={step} />
            <StepHeading step="Download the plugin for ChatGPT" />
          </OneOf>
        ) : oneButton ? (
          <OneOf shown={programTerminal ? 1 : 0}>
            <StepHeading step={`Set up ${nameOf(client)} on this computer`} />
            <StepHeading step="Run the command in your terminal" />
          </OneOf>
        ) : (
          // Without the one button, the program's download is in its own
          // card above: this card is the command's.
          <StepHeading step={step} />
        )}
        {oneButton && (
          // Like Desktop's other way to set up: it belongs to the step it
          // replaces, so it shares the heading's line. The two texts share a
          // box of the longer one's width: the shorter one ends at the card's
          // edge too, where the heading line ends.
          <TextButton
            onClick={() => pickProgramTerminal(!programTerminal)}
            className="text-xs text-muted-foreground"
          >
            <OneOf
              inline
              className="justify-items-end"
              shown={programTerminal ? 1 : 0}
            >
              <span>Or connect with the CLI</span>
              <span>Or use the desktop app</span>
            </OneOf>
          </TextButton>
        )}
        {client.id === "chatgpt" && (
          <TextButton
            onClick={() => setChatgptWeb(!chatgptWeb)}
            className="text-xs text-muted-foreground"
          >
            <OneOf
              inline
              className="justify-items-end"
              shown={webPlugin ? 1 : 0}
            >
              <span>Using ChatGPT on the web? Download the plugin</span>
              <span>Using the desktop app? Use terminal setup</span>
            </OneOf>
          </TextButton>
        )}
        {download && (
          // The other way to set up Desktop belongs to the step it replaces,
          // so it shares the heading's line.
          <TextButton
            onClick={() => setDesktopTerminal(!desktopTerminal)}
            className="text-xs text-muted-foreground"
          >
            <OneOf
              inline
              className="justify-items-end"
              shown={desktopTerminal ? 1 : 0}
            >
              <span>Desktop in third-party mode? Use terminal setup</span>
              <span>Desktop in standard mode? Download the installer</span>
            </OneOf>
          </TextButton>
        )}
      </div>

      {download ? (
        <>
          <OneOf
            shown={desktopTerminal ? 1 : 0}
            className="mt-2 px-1 text-xs text-muted-foreground"
          >
            <p>
              Open Claude Desktop Settings → Extensions and install the
              downloaded .MCPB file. Your browser guides you through sign-in,
              then setup closes and reopens Desktop.
            </p>
            <p>
              Run it in a terminal on the computer where you use Claude Desktop.
              Setup needs Python 3.9 or newer, and Claude Code for subscription
              sign-in.
            </p>
          </OneOf>
          <ConnectCommandPanel
            // Remount on a changed selection; the panel reads it once.
            key={setupKey}
            variant="download"
            client={client}
            exclude={leftOutParts}
            pluginSlugs={
              picks.pluginIds === null
                ? undefined
                : keptPlugins.map((p) => p.slug)
            }
            mcpGateways={data.gateway ? [data.gateway] : null}
            mcpGatewayId={data.gateway?.id ?? null}
            onMcpGatewaySelect={() => {}}
            llmProxyId={data.llmProxyId}
            shownProviders={data.shownProviders}
            urlProvider={null}
            onProviderSelect={() => {}}
            baseUrl={data.baseUrl}
            skillsEnabled={data.skillsEnabled}
            pluginsEnabled={data.pluginsEnabled}
            onStarted={startFinishing}
            onRoutingChange={setDesktopRouted}
            terminal={desktopTerminal}
            setupCache={desktopSetups.current}
            // The terminal command follows the page's OS switch; the
            // installer runs on the computer that downloads it.
            platform={
              desktopTerminal ? (windows ? "windows" : "macos") : undefined
            }
          />
          {/* The OS switch's column stays reserved without it, so the steps
              keep one width in both modes. */}
          <SetupNextSteps
            platformControl={
              <TextButton
                onClick={() => setWindows(!windows)}
                aria-hidden={!desktopTerminal}
                tabIndex={desktopTerminal ? undefined : -1}
                // Hidden, it holds its column only where there is one, like
                // the steps' own placeholder.
                className={cn(
                  "self-start",
                  !desktopTerminal && "invisible hidden @xl:block",
                )}
              >
                <OneOf inline shown={windows ? 0 : 1}>
                  <span>Use the macOS / Linux command</span>
                  <span>Use the Windows command</span>
                </OneOf>
              </TextButton>
            }
          >
            <OneOf shown={!desktopTerminal ? 0 : windows ? 1 : 2}>
              {[
                { terminal: false, windows },
                { terminal: true, windows: true },
                { terminal: true, windows: false },
              ].map((variant) => (
                <ol
                  key={`${variant.terminal}-${variant.windows}`}
                  className="mt-1 list-decimal space-y-0.5 pl-4"
                >
                  {desktopNextSteps({
                    ...variant,
                    connector,
                    connectorUrl: desktopProxied ? null : connectorUrl,
                  }).map((line) => (
                    <li key={line.key}>{line.content}</li>
                  ))}
                </ol>
              ))}
            </OneOf>
          </SetupNextSteps>
          {/* What the LLM proxy costs Desktop, last in the card, in either
              setup mode. A proxy with no provider to back it routes nothing,
              and Desktop then keeps syncing. */}
          {choices.proxy &&
            data.partsFor(client).proxy &&
            desktopRouted !== false && (
              <DesktopHistoryNotice
                size="xs"
                className="mx-1 mt-5"
                keepSync={
                  <>
                    To keep sync, turn off the LLM proxy in{" "}
                    <TextButton
                      className="font-medium"
                      onClick={onChooseWhatToInclude}
                    >
                      Choose what to include
                    </TextButton>
                    .
                  </>
                }
              />
            )}
        </>
      ) : client.id === "chatgpt" ? (
        <>
          <OneOf
            shown={webPlugin ? 1 : 0}
            className="mt-2 px-1 text-xs text-muted-foreground"
          >
            <p>
              Run it on the computer where you use ChatGPT. Setup needs Node.js
              18 or newer. Approve in your browser to install the {data.appName}{" "}
              plugin
              {choices.proxy && data.partsFor(client).proxy
                ? " and configure local model routing."
                : "."}
            </p>
            <p>
              Upload the downloaded .ZIP file in ChatGPT Plugins and connect
              your account. The plugin connects your tools for web chats and
              dots. Local model routing requires terminal setup.
            </p>
          </OneOf>
          <ChatgptGatewaySetup
            gateway={choices.tools ? data.gateway : null}
            baseUrl={data.baseUrl}
            includeSkills={data.skillsEnabled && choices.skills}
            sizingCommand={chatgptCommand ?? ""}
            disabled={data.revalidating}
            showTerminal={!webPlugin}
            terminalAction={
              <ScriptBlock
                command={chatgptCommand ?? ""}
                copied={copied}
                disabled={!origin || data.revalidating || !chatgptCommand}
                onCopy={copy}
                onSelectionCopy={textCopied}
                className="mt-0 pb-1.5 [&_pre]:pr-5 [&_pre]:[scrollbar-width:thin]"
              />
            }
            terminalNextSteps={
              <SetupNextSteps
                platformControl={
                  <TextButton
                    onClick={() => setWindows(!windows)}
                    className="self-start"
                  >
                    <OneOf inline shown={windows ? 0 : 1}>
                      <span>Use the macOS / Linux command</span>
                      <span>Use the Windows command</span>
                    </OneOf>
                  </TextButton>
                }
              >
                <OneOf shown={windows ? 0 : 1}>
                  {[true, false].map((forWindows) => (
                    <ol
                      key={String(forWindows)}
                      className="mt-1 list-decimal space-y-0.5 pl-4"
                    >
                      {choices.tools && data.partsFor(client).tools && (
                        <li>Finish the gateway sign-in in your browser.</li>
                      )}
                      <li>
                        {forWindows
                          ? "Quit ChatGPT, including its system tray icon, and open it again."
                          : "Quit ChatGPT and open it again."}
                      </li>
                      <li>
                        Start a local Work or Codex conversation and select the{" "}
                        {data.appName} plugin.
                      </li>
                    </ol>
                  ))}
                </OneOf>
              </SetupNextSteps>
            }
          />
        </>
      ) : manual ? (
        // The steps start right here, in the band.
        <div
          key={`manual-${client.id}`}
          className="motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-top-1 motion-safe:duration-300"
        >
          <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 px-1 text-xs text-muted-foreground">
            <span>Copy each block into {nameOf(client)}, top to bottom.</span>
          </div>
          <ManualSteps
            client={client}
            data={data}
            includeSkills={choices.skills}
          />
        </div>
      ) : (
        <>
          {/* What happens next, right above the prompt it's about. */}
          <div className="mt-2 space-y-1 px-1 text-xs text-muted-foreground">
            {/* One line: what happens, then that it comes off again. */}
            {oneButton && (
              // Both ways say it in one line, so the switch moves nothing.
              <OneOf shown={programTerminal ? 1 : 0}>
                <p>
                  Do this on the computer where you use {nameOf(client)}.
                  Connecting opens a browser page, and changes nothing until you
                  approve.
                </p>
                <p>
                  Run it in a terminal on the computer where you use{" "}
                  {nameOf(client)}. It opens a browser page, and changes nothing
                  until you approve.
                </p>
              </OneOf>
            )}
            {!oneButton && (
              <p>
                {program ? (
                  <>
                    Run it in a terminal on the computer where you use{" "}
                    {nameOf(client)}.{" "}
                    <span>
                      It opens a browser page, and changes nothing until you
                      approve.
                    </span>
                  </>
                ) : script ? (
                  <>
                    Run it in a terminal on the computer where you use{" "}
                    {nameOf(client)}. It needs Node.js{" "}
                    <span>{client.id === "pi" ? "22.19" : "18"}</span> or newer,
                    opens a browser page, and changes nothing until you approve.
                    {client.id === "kimi-code" && (
                      <span>
                        {" "}
                        Install Kimi Code 2.3.3 or later first, so kimi
                        --version works in a new terminal.
                      </span>
                    )}
                    {client.id === "pi" && (
                      <span>
                        {" "}
                        Install @earendil-works/pi-coding-agent 1.4 or later
                        first: pnpm add -g @earendil-works/pi-coding-agent. Keep
                        the MCP gateway and OpenAI model routing enabled.
                      </span>
                    )}
                  </>
                ) : (
                  <>
                    {sentenceNameOf(client)} checks what it supports and asks
                    before changing anything.
                  </>
                )}
              </p>
            )}
          </div>

          {oneButton && !programTerminal && (
            <ConnectProgramButton
              appLabel={nameOf(client)}
              disabled={!origin || data.revalidating}
              connectClick={connectClick}
            />
          )}

          {commandShown &&
            (script && command ? (
              <ScriptBlock
                command={command}
                copied={copied}
                disabled={!origin || data.revalidating}
                onCopy={copy}
                onSelectionCopy={textCopied}
                // The box of the button it replaces: the switch moves
                // nothing.
                className={oneButton ? COMPACT_SCRIPT_BLOCK : ""}
              />
            ) : (
              <PromptRow
                className="mt-2"
                text={text}
                placeholder="Everything is left out. Choose at least one thing to include."
                copied={copied}
                disabled={!origin || data.revalidating}
                onCopy={copy}
                // Copying the selected text counts like the button.
                onSelectionCopy={textCopied}
              />
            ))}

          {/* The CLI's install command in the download card adds this
              deployment itself. */}
          {program && commandShown && !programCli && (
            <p className="mt-2 px-1 text-xs text-muted-foreground">
              First time with this deployment on this computer?{" "}
              <ProfileDownloadLink>Download its profile</ProfileDownloadLink>,
              then run{" "}
              <code className="rounded bg-muted px-1 py-0.5 text-[11px]">
                archestra context add
              </code>{" "}
              with the file.
            </p>
          )}

          {/* The terminal's next steps: the one button's show in its status. */}
          {script && commandShown && (
            <div className="mt-4 grid gap-x-8 gap-y-2 px-1 text-xs text-muted-foreground md:grid-cols-[minmax(0,1fr)_auto]">
              <div>
                <p className="font-semibold text-foreground">
                  When it finishes
                </p>
                {/* Its own count, from 1: a browser numbered it from 2 once,
                    for a cause not found. */}
                <ol className="mt-1 list-decimal space-y-0.5 pl-4 [counter-reset:list-item]">
                  {(program
                    ? programNextSteps(client, launchCommand)
                    : scriptNextSteps(client, data.appName)
                  ).map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                  <li>
                    The full next steps are printed at the end of the output.
                  </li>
                </ol>
              </div>
              {/* The program's command is the same on every system; its
                  download has a system of its own. */}
              {!program && (
                <TextButton
                  onClick={() => setWindows(!windows)}
                  className="self-start"
                >
                  {windows
                    ? "Use the macOS / Linux command"
                    : "Use the Windows command"}
                </TextButton>
              )}
            </div>
          )}
        </>
      )}
    </Band>
  );

  return (
    <>
      {program && (
        // The program's one download on the page, in a card of its own
        // above the setup it serves.
        <>
          <ProgramDownloadTile
            appName={data.appName}
            addLink={
              oneButton
                ? programLink({
                    action: "context",
                    origin: window.location.origin,
                  })
                : undefined
            }
            target={programTarget}
            onTargetChange={pickProgramTarget}
            processorKnown={processorKnown}
            appTargets={appTargets}
            clickRun={waitingRun}
            downloaded={clickTaken ? null : downloaded}
            onDownload={setDownloaded}
            cli={programCli}
            onCliChange={pickProgramCli}
            installAddsContext={installAddsContext(manifest)}
            dim={phase === "connected"}
          />
          <Connector />
        </>
      )}
      {band}
      <AfterConnect
        phase={phase}
        client={run.client}
        script={run.script}
        connector={connector}
        welcome={
          origin
            ? welcomePrompt({
                clientId: run.client.id,
                origin,
                appName: data.appName,
                serverName: run.serverName,
              })
            : null
        }
        // n8n has no agent to follow up with; "everything left out" has
        // nothing to follow up on.
        showLink={
          readsPrompts(client) && (setup !== "prompt" || prompt !== null)
        }
        onPhase={setPhase}
        offer={{ client, open: offerFor === client.id }}
        onOffer={(open) => setOfferFor(open ? client.id : null)}
        connectedText={
          run.fromRun
            ? clickConnectedText(run.client, launchCommand)
            : run.program
              ? programConnectedText(run.client, launchCommand)
              : undefined
        }
        connectedParts={
          run.fromRun ? (
            run.parts?.length || run.signedIn ? (
              <RunParts
                parts={run.parts ?? []}
                signedIn={run.signedIn}
                className="px-1"
              />
            ) : undefined
          ) : run.program ? (
            <NewSetupReport
              clientId={run.client.id}
              app={nameOf(run.client)}
              className="px-1"
            />
          ) : undefined
        }
        runCard={(onClose) => (
          <RunStatusCard
            run={connectClick.run ?? null}
            checkedAt={connectClick.checkedAt}
            appLabel={nameOf(run.client)}
            signInExpected={signInExpected}
            onClose={onClose}
          />
        )}
      />
    </>
  );
}

/**
 * The "When it finishes" list for an app the `archestra` program sets up. The
 * program offers the gateway's sign-in, and prints the command that starts
 * the app instead of starting it (design §9.4).
 */
function programNextSteps(
  client: ConnectClient,
  launchCommand: string | null,
): string[] {
  return [
    "Say yes when the terminal offers to sign you in to the gateway.",
    launchCommand
      ? `Open a new terminal and run ${launchCommand} to start ${nameOf(client)}.`
      : `Start ${nameOf(client)} again.`,
  ];
}

/**
 * What the connected card says after the one button's connect: set up and
 * signed in, as its status showed.
 */
function clickConnectedText(
  client: ConnectClient,
  launchCommand: string | null,
): string {
  const name = nameOf(client);
  return launchCommand
    ? `Start ${name} with ${launchCommand}, then paste this into the new session.`
    : `Start ${name} again, then paste this into a new session.`;
}

/** What the connected card says after the program's run is approved. */
function programConnectedText(
  client: ConnectClient,
  launchCommand: string | null,
): string {
  const name = nameOf(client);
  return launchCommand
    ? `Once the terminal says setup is done, open a new terminal and run ${launchCommand}. Then paste this into the new ${name} session.`
    : `Once the terminal says setup is done, start ${name} again and paste this into a new session.`;
}

/**
 * Claude Desktop's "When it finishes" list, for the installer or the terminal
 * setup. Desktop has no installer-made way to turn a connector on, so the
 * gateway steps are the user's.
 */
function desktopNextSteps({
  terminal,
  windows,
  connector,
  connectorUrl,
}: {
  terminal: boolean;
  windows: boolean;
  connector: string | null;
  /**
   * Set when Desktop stays signed in to Claude.ai (no LLM proxy). That mode
   * ignores connectors an installer registers, so the user adds the gateway
   * as a custom connector.
   */
  connectorUrl: string | null;
}): { key: string; content: ReactNode }[] {
  const steps: { key: string; content: ReactNode }[] = [];
  if (!terminal) {
    steps.push({
      key: "restart",
      content: windows
        ? "If Desktop doesn't restart after extension installation, quit it (choose Exit from its tray icon) and open it again."
        : "If Desktop doesn't restart after extension installation, quit it and open it again.",
    });
  } else if (windows) {
    steps.push({
      key: "exit",
      content:
        "When the terminal asks, choose Exit from the Claude icon in the system tray. Setup then reopens Desktop.",
    });
  }
  if (connector && connectorUrl) {
    steps.push(
      {
        key: "add",
        content: (
          <>
            Without the LLM proxy, Desktop ignores connectors the installer
            adds, so add it yourself: Settings → Connectors → Add custom
            connector, named <strong>{connector}</strong>, with this URL:
            <span className="mt-0.5 flex items-center gap-1">
              <code className="truncate rounded bg-muted px-1">
                {connectorUrl}
              </code>
              <CopyButton text={connectorUrl} size={12} />
            </span>
          </>
        ),
      },
      {
        key: "enable",
        content: (
          <>
            Click Connect and approve in your browser. In a chat, turn it on
            under + → Connectors.
          </>
        ),
      },
    );
  } else if (connector) {
    steps.push(
      {
        key: "connect",
        content: (
          <>
            Open Settings → Connectors in Desktop and connect the new{" "}
            <strong>{connector}</strong> connector. Complete sign-in and approve
            access in your browser.
          </>
        ),
      },
      {
        key: "enable",
        content: (
          <>
            In a new conversation, open + → Connectors and turn on{" "}
            <strong>{connector}</strong> if it is off.
          </>
        ),
      },
    );
  }
  return steps;
}

/**
 * The Script option's "When it finishes" list. It follows the installer's own
 * ending (each agent's ending in
 * backend/src/services/agent-connection-setup/agents/), which prints in full at
 * the end of the output.
 */
function scriptNextSteps(client: ConnectClient, appName: string): string[] {
  switch (client.id) {
    case "claude-code":
      return [
        "Say yes when the terminal offers to sign you in to the gateway.",
        "Press Enter when it offers to start Claude Code, or run the claude command it prints in a new terminal. Skills load on their own.",
      ];
    case "cursor":
      return [
        "Quit Cursor when the terminal asks, and reopen it after setup. It then loads the Guardrails hooks, the shared skills and its changed settings.",
        "Open Customize > MCPs and sign in to the gateway.",
        "Open a folder before you start a chat, and keep the chat on this computer. A Cloud chat runs on Cursor's servers, without the gateway or Guardrails.",
      ];
    case "codex":
      return [
        "Say yes when the terminal offers to sign you in to the gateway.",
        "Press Enter when it offers to start Codex, or run the codex command it prints in a new terminal.",
        "For skills, run /plugins in Codex and install the plugin.",
      ];
    case "pi":
      return [
        "Sign in with the pi mcp login command printed by the installer.",
        "Open a new terminal and run arcpi. It checks proxy access, gateway sign-in and shared skills before starting.",
        "Use the startup menu or arcpi --disconnect to restore the saved configuration. Shared marketplace files and local skills are preserved.",
        "Compaction and tree summaries use the connected proxy and retain the policy session. Nested tool calls remain blocked.",
      ];
    case "kimi-code":
      return [
        "If you use your own Kimi key, sign in to Kimi Code first with kimi login, or set KIMI_API_KEY (MOONSHOT_API_KEY for Moonshot).",
        "Say yes when the terminal offers to sign you in to the gateway.",
        "Press Enter when it offers to start Kimi Code, or run the kimi command it prints in a new terminal.",
      ];
    case "grok-build":
      return [
        "Open a new terminal and run grok to use the managed startup check. In the current terminal, use node ~/.archestra/grok/launch.cjs (PowerShell: node $HOME/.archestra/grok/launch.cjs). The first governed LLM reply shows its server-issued protected session receipt.",
        `Your native SuperGrok login and model catalog are reused. Use /model or -m to select a native model; ${appName} protection stays separate in the session receipt. To renew login, use /login inside Grok or node ~/.archestra/grok/login.cjs. MCP authorization remains separate: node ~/.archestra/grok/sign-in.cjs.`,
        "Protected foreground and background subagents are supported, including resume. Workflows, monitors and scheduled execution remain blocked. Use an interactive session for approvals.",
        "Disconnect with node ~/.archestra/grok/disconnect.cjs; unrelated settings and logins are preserved.",
      ];
    case "copilot-cli":
      return [
        "If you connected an LLM provider, its settings are saved in providers.json and the model in settings.json. Leave COPILOT_MODEL and the COPILOT_PROVIDER_* variables unset.",
        "Press Enter when it offers to start Copilot CLI, or run the copilot command it prints in a new terminal. It opens the browser to sign in to the gateway.",
      ];
    case "opencode":
      return [
        "Say yes when the terminal offers to sign you in to the gateway.",
        "Close OpenCode if it's open, then press Enter when it offers to start it.",
      ];
    case "kilo":
      return [
        "Say yes when the terminal offers to sign you in to the gateway.",
        "Close Kilo Code if it's open, then press Enter when it offers to start it.",
      ];
    default:
      return [`Restart ${nameOf(client)}.`];
  }
}

// === Connect band heading: the one instruction ===

function currentStep(
  client: ConnectClient,
  setup: SetupMode,
  routed: boolean,
): string {
  const name = nameOf(client);
  switch (setup) {
    case "manual":
      return client.id !== "chatgpt"
        ? `Follow the steps for ${name}`
        : routed
          ? "Set up ChatGPT"
          : "Install the ChatGPT plugin";
    case "script":
      return "Run the command in your terminal";
    case "download":
      return `Download the installer for ${name}`;
    case "prompt":
      return `Paste the prompt into ${name}`;
  }
}

function ManualSteps({
  client,
  data,
  includeSkills,
}: {
  client: ConnectClient;
  data: ConnectPageData;
  includeSkills: boolean;
}) {
  const steps = useManualSteps(client, data, includeSkills);
  if (steps.length === 0)
    return (
      <p className="mt-4 rounded-2xl border border-dashed p-5 text-sm text-muted-foreground">
        Manual setup isn't available for your account. Ask your admin for access
        to the MCP gateway.
      </p>
    );
  return (
    <ol className="mt-4 flex flex-col rounded-2xl border bg-background p-6 md:p-8">
      {steps.map((s, i) => (
        <li
          key={s.key}
          className="relative grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-4 pb-9 last:pb-0"
        >
          {i < steps.length - 1 && (
            <span
              aria-hidden
              className="absolute top-8 bottom-1 left-[0.875rem] w-px bg-border"
            />
          )}
          <span className="grid size-7 place-items-center rounded-full border bg-background text-xs tabular-nums text-muted-foreground">
            {i + 1}
          </span>
          <div className="min-w-0">
            <h3 className="pt-1 text-sm font-semibold">{s.title}</h3>
            <div className="mt-3 min-w-0 max-w-5xl">{s.content}</div>
          </div>
        </li>
      ))}
    </ol>
  );
}

// === Guardrails status ===

/**
 * Agents OpenAPPA follows natively (the Claude Code, Claude Desktop, Codex,
 * Copilot CLI, Cursor, OpenCode, Kilo Code and Pi adapters in
 * backend/src/proxy/plugins/appa-plugin-archestra/session-identity.ts). Others
 * count as unsupported unless they send OpenAPPA session headers, which the
 * agents on this page don't.
 */
const GUARDRAILS_NATIVE = new Set(Object.keys(NATIVE_SESSION_CLIENT_LABELS));

/**
 * What the guardrails do for this agent, from the real deployment setting.
 * Guardrails sit on the LLM proxy, so they only see an agent whose model
 * requests go through it. null: the user can't read the setting.
 */
function guardrailsStatus(
  data: ConnectPageData,
  client: ConnectClient,
  routed: boolean,
  /** Setup connects this agent to the MCP gateway. */
  gateway: boolean,
): {
  tone?: "ok" | "observe" | "warn" | "block";
  label: string;
  detail: string;
} | null {
  const { state, observing } = data.guardrails;
  if (state === null) return null;
  // A reached agent's calls are checked; under Observe they still run.
  const checked = (detail: string) =>
    observing
      ? {
          tone: "observe" as const,
          label: "Observe only",
          detail: `${detail} Under Observe each call is checked and recorded, but not blocked.`,
        }
      : { tone: "ok" as const, label: "Enforced", detail };
  // Four states: Enforced, Observe only (checked and recorded, not blocked),
  // Not enforced (requests bypass the guardrails and run without checks) and
  // Blocked.
  if (state === "off")
    return {
      tone: "warn",
      label: "Not enforced",
      detail: `Your admin hasn't turned on guardrails, so ${client.label}'s tool calls aren't checked against the policy.`,
    };
  // Cursor's setup installs hooks that check every chat, so its guardrails
  // do not depend on where its models run. The hooks come with the MCP
  // gateway, which approvals also go through: a setup without it adds none.
  if (client.id === "cursor" && !routed)
    return gateway
      ? checked(
          `Each of ${client.label}'s tool calls is checked against your organization's policy, through hooks that setup adds to ${client.label}. ${client.label} keeps its own models and your ${client.label} plan.`,
        )
      : {
          tone: "warn",
          label: "Not enforced",
          detail: `Guardrails reach ${client.label} through hooks that setup adds together with the MCP gateway, and the gateway is left out, so ${client.label}'s tool calls aren't checked against the policy. Turn it back on in Choose what to include.`,
        };
  if (!routed)
    return {
      tone: "warn",
      label: "Not enforced",
      detail:
        client.proxy.kind === "unsupported"
          ? `Guardrails work through the LLM proxy, and ${client.label} sends its model requests to its own service, so its tool calls aren't checked against the policy.`
          : `Guardrails work through the LLM proxy, and it's off for ${client.label}, so its tool calls aren't checked against the policy.`,
    };
  if (client.id === "chatgpt")
    return checked(
      "Each tool call in the desktop app's Work and Codex tabs is checked against your organization's policy. Chats and dots run on OpenAI's servers, so they aren't checked.",
    );
  if (GUARDRAILS_NATIVE.has(client.id))
    return checked(
      `Each of ${client.label}'s tool calls is checked against your organization's policy.`,
    );
  return state === "block"
    ? {
        tone: "block",
        label: "Blocked",
        detail: `Guardrails don't recognize ${client.label}, and your org blocks unrecognized agents, so the LLM proxy rejects its model requests.`,
      }
    : {
        tone: "warn",
        label: "Not enforced",
        detail: `Guardrails don't recognize ${client.label}, and your org lets unrecognized agents through, so its tool calls aren't checked against the policy.`,
      };
}

// === Profile card ===

/** "See all 5 skills", or "See the skill" when there's one. */
function seeAllLabel(count: number, noun: string) {
  return count === 1
    ? `See the ${noun}`
    : `See all ${fmt(count)} ${plural(count, noun)}`;
}

// Up to this many entries per list; the See all row under them shows the rest.
const SERVER_ROWS = 4;
const SKILL_ROWS = 4;
const PLUGIN_ROWS = 4;

/** How the plugins land in this agent, after the setup. */
function pluginInstallNote(client: ConnectClient): string {
  switch (client.id) {
    case "codex":
      return "approve their hooks in /hooks after setup";
    case "cursor":
      return "you add them in Cursor after setup";
    default:
      return "installed with the setup";
  }
}

interface StatusItem {
  id: string;
  icon: ReactNode;
  label: string;
  /** The state in words, or the switch that sets it. */
  state: ReactNode;
  /** The info button after the state. */
  tip: ReactNode;
}

function ProfileCard({
  data,
  client,
  servers,
  tools,
  skills,
  skillsOff,
  plugins,
  pluginsOff,
  routed,
  choices,
  onOpen,
  includeButtonRef,
}: {
  data: ConnectPageData;
  client: ConnectClient;
  /** This agent's model requests go through the LLM proxy. */
  routed: boolean;
  /** The card's Choose what to include button. */
  includeButtonRef: RefObject<HTMLButtonElement | null>;
  /** Every skill on offer; dimmed when the user leaves skills out. */
  skills: ConnectPageSkill[];
  skillsOff: boolean;
  /** Every plugin on offer for this agent; dimmed when left out. */
  plugins: ConnectPlugin[];
  pluginsOff: boolean;
  servers: ConnectServer[];
  tools: number | null;
  choices: ConnectChoices;
  /** Opens a dialog; for servers and skills, on one row's item. */
  onOpen: (d: DialogKind, item?: string) => void;
}) {
  // Servers and skills show whenever the org offers them, even empty, so
  // the card keeps its shape; then they say so in place of a list. Plugins
  // only show once this agent has one.
  const skillsOn = data.skillsEnabled && data.partsFor(client).skills;
  const pluginsOn = data.partsFor(client).plugins;
  const proxyOn = data.partsFor(client).proxy;
  const guardrailsDocsUrl = getFrontendDocsUrl(
    DocsPage.PlatformAiToolGuardrailsClients,
  );
  const sessionHeadersDocsUrl = getFrontendDocsUrl(
    DocsPage.PlatformAiToolGuardrailsClients,
    "session-headers",
  );
  const guardrailsClientNames = new Intl.ListFormat("en", {
    style: "long",
    type: "conjunction",
  }).format(Object.values(NATIVE_SESSION_CLIENT_LABELS));

  // One line under the lists. A future capability is one more entry.
  const status: StatusItem[] = [];
  // The LLM proxy's real state for this agent: the admin setting, whether
  // the agent can use a custom model endpoint, then the user's choice.
  const proxyReason = !data.llmProxyEnabled
    ? `Your admin hasn't turned on ${data.appName}'s LLM proxy, so ${client.label} calls its model provider directly.`
    : client.proxy.kind === "unsupported"
      ? `${client.label} can't send its model requests to ${data.appName}'s LLM proxy, so it calls its model provider directly.`
      : !routed && client.id === "cursor"
        ? `${client.label} keeps its own models and your ${client.label} plan. To use ${data.appName}'s models in ${client.label} instead, turn the LLM proxy on in Choose what to include. ${client.label}'s own models do not run while it uses ${data.appName}'s.`
        : !routed
          ? `You turned the LLM proxy off, so ${client.label} calls its model provider directly. Turn it back on in Choose what to include.`
          : client.id === "chatgpt"
            ? `The desktop app's Work and Codex tabs send their model requests through ${data.appName}'s LLM proxy. Same models, plus your org's limits, logging and cost tracking. Chats and dots keep using OpenAI's servers.`
            : `${client.label}'s model requests go through ${data.appName}'s LLM proxy. Same models, plus your org's limits, logging and cost tracking.`;
  status.push({
    id: "routing",
    icon: (
      <Cpu className={cn(routed && "text-emerald-600 dark:text-emerald-400")} />
    ),
    label: "LLM proxy",
    tip: (
      <InfoTip label="What the LLM proxy does">
        <TipBody reason={proxyReason} />
      </InfoTip>
    ),
    state: !data.llmProxyEnabled
      ? "Not active"
      : !proxyOn
        ? "Not supported"
        : choices.proxy
          ? "On"
          : "Off",
  });
  const guard = guardrailsStatus(
    data,
    client,
    routed,
    choices.tools && data.partsFor(client).tools,
  );
  if (guard)
    status.push({
      id: "guardrails",
      icon:
        guard.tone === "ok" ? (
          <ShieldCheck className="text-emerald-600 dark:text-emerald-400" />
        ) : guard.tone === "observe" ? (
          <ShieldCheck className="text-amber-600 dark:text-amber-400" />
        ) : (
          <ShieldOff
            className={cn(
              guard.tone === "block"
                ? "text-destructive"
                : "text-amber-600 dark:text-amber-400",
            )}
          />
        ),
      label: "Guardrails",
      tip: (
        <InfoTip label="What the guardrails do">
          <TipBody reason={guard.detail} />
          {!GUARDRAILS_NATIVE.has(client.id) && (
            <span className="mt-2 block">
              LLM proxy guardrails support only{" "}
              {guardrailsDocsUrl ? (
                <Link
                  href={guardrailsDocsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline decoration-muted-foreground/50 underline-offset-4 hover:decoration-current"
                >
                  {guardrailsClientNames}
                </Link>
              ) : (
                <span>{guardrailsClientNames}</span>
              )}{" "}
              out of the box. For other clients,{" "}
              {sessionHeadersDocsUrl ? (
                <Link
                  href={sessionHeadersDocsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline decoration-muted-foreground/50 underline-offset-4 hover:decoration-current"
                >
                  add APPA session headers
                </Link>
              ) : (
                <span>add APPA session headers</span>
              )}
              .
            </span>
          )}
        </InfoTip>
      ),
      state: guard.label,
    });

  const included =
    (skillsOn && !skillsOff ? data.totalSkills : 0) +
    (pluginsOff ? 0 : plugins.length);

  return (
    <aside
      aria-label={`What ${client.label} gets`}
      className="relative min-w-0 rounded-3xl border bg-card shadow-sm"
    >
      <StepPill>
        <span key={`icon-${client.id}`} className="connect-icon">
          <ClientIcon client={client} size={16} />
        </span>
        <span key={`label-${client.id}`}>What {client.label} gets</span>
      </StepPill>

      <div className="px-5 pt-6 pb-5">
        {/* One short line; the lists below speak for themselves. The card's
            one place to leave parts out sits across from it. */}
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
          <p className="text-sm leading-snug text-pretty text-foreground">
            {cardIntro(data, servers, included)}
          </p>
          {(data.gateways.length > 1 ||
            data.partsFor(client).skills ||
            pluginsOn ||
            proxyOn) && (
            <Button
              ref={includeButtonRef}
              variant="ghost"
              size="xs"
              className="-mr-1.5 shrink-0 text-muted-foreground"
              onClick={() => onOpen("include")}
            >
              <SlidersHorizontal />
              Choose what to include
            </Button>
          )}
        </div>

        {/* Lists keep their height whatever is picked or left out: each
            holds its rows plus See all, and headers stay on one line, so the
            card doesn't jump between agents. */}
        <ul
          className={cn(
            "mt-3 grid gap-x-8 gap-y-5",
            skillsOn && pluginsOn
              ? "@min-[44rem]:grid-cols-3"
              : skillsOn || pluginsOn
                ? "@min-[36rem]:grid-cols-2"
                : "",
          )}
        >
          <li className="relative min-w-0">
            {data.servers.length === 0 && tools === 0 ? (
              <ListBlock
                icon={<Wrench />}
                title="MCP servers"
                sub="0 tools"
                muted
                empty="No tools are available to your account through this gateway."
              />
            ) : (
              <ListBlock
                icon={<Wrench />}
                title={`${fmt(servers.length)} MCP ${plural(servers.length, "server")}`}
                sub={
                  tools === null
                    ? data.toolPreviewError
                      ? "Tool counts unavailable"
                      : "View tool counts and context cost"
                    : `${fmt(tools)} ${plural(tools, "tool")}${data.progressive ? " loaded, more on demand" : ""}`
                }
                // The context cost sits on the header, across from the count.
                aside={
                  tools !== null && tools > 0 && data.toolTokens ? (
                    <ToolLoadingNote
                      progressive={data.progressive}
                      startingTools={data.startingTools}
                      clientId={client.id}
                      tools={tools}
                      tokens={data.toolTokens.total}
                      count={data.toolTokens.count}
                    />
                  ) : undefined
                }
                onTitle={() => onOpen("servers")}
                seeAll={seeAllLabel(servers.length, "MCP server")}
              >
                {servers.slice(0, SERVER_ROWS).map((s) => (
                  <ListRow
                    key={s.key}
                    onClick={() => onOpen("servers", s.key)}
                    title={`View ${s.name} tools`}
                  >
                    <McpCatalogIcon
                      icon={s.icon}
                      catalogId={s.catalogId ?? undefined}
                      size={15}
                    />
                    <span className="min-w-0 flex-1 truncate text-foreground">
                      {s.name}
                    </span>
                  </ListRow>
                ))}
              </ListBlock>
            )}
          </li>

          {skillsOn && skills.length === 0 && (
            <li className="relative min-w-0">
              <ListBlock
                icon={<BookOpen />}
                title="Skills"
                sub="none yet"
                muted
                empty="Your organization hasn't shared any skills yet. They show up here."
              />
            </li>
          )}
          {skillsOn && skills.length > 0 && (
            <li className="relative min-w-0">
              <ListBlock
                icon={<BookOpen />}
                title={
                  skillsOff
                    ? "Skills off"
                    : `+${fmt(data.totalSkills)} ${plural(data.totalSkills, "skill")}`
                }
                sub={
                  skillsOff
                    ? "turn them on in Choose what to include"
                    : "loaded when a task needs one"
                }
                muted={skillsOff}
                onTitle={() => onOpen("skills")}
                seeAll={seeAllLabel(data.totalSkills, "skill")}
              >
                {skills.slice(0, SKILL_ROWS).map((s) => (
                  <ListRow
                    key={s.id}
                    onClick={() => onOpen("skills", s.id)}
                    title={s.description}
                  >
                    <span className="min-w-0 flex-1 truncate text-foreground">
                      {s.name}
                    </span>
                  </ListRow>
                ))}
              </ListBlock>
            </li>
          )}

          {pluginsOn && (
            <li className="relative min-w-0">
              <ListBlock
                icon={<Puzzle />}
                title={
                  pluginsOff
                    ? "Plugins off"
                    : `+${fmt(plugins.length)} ${plural(plugins.length, "plugin")}`
                }
                sub={
                  pluginsOff
                    ? "turn them on in Choose what to include"
                    : pluginInstallNote(client)
                }
                muted={pluginsOff}
                onTitle={() => onOpen("plugins")}
                seeAll={seeAllLabel(plugins.length, "plugin")}
              >
                {plugins.slice(0, PLUGIN_ROWS).map((p) => (
                  <ListRow
                    key={p.id}
                    onClick={() => onOpen("plugins")}
                    title={p.description ?? p.name}
                  >
                    <span className="min-w-0 flex-1 truncate text-foreground">
                      {p.name}
                    </span>
                  </ListRow>
                ))}
              </ListBlock>
            </li>
          )}
        </ul>
      </div>

      {/* One line along the bottom: how the agent's requests are handled.
          The items meet on the card's center, under the line down to the
          connect card. */}
      {status.length > 0 && (
        <div className="grid grid-cols-2 items-center gap-x-8 rounded-b-3xl border-t bg-muted/30 px-5 py-2 text-xs">
          {status.map((c, i) => (
            <div
              key={c.id}
              data-status-chip
              className={cn(
                "flex min-w-0 items-center gap-1.5 [&>svg]:size-3.5 [&>svg]:shrink-0",
                i === 0 ? "justify-self-end" : "justify-self-start",
                // A lone item sits on the center.
                status.length === 1 && "col-span-2 justify-self-center",
              )}
            >
              {c.icon}
              <span className="font-semibold">{c.label}</span>
              <span aria-hidden className="text-muted-foreground/60">
                ·
              </span>
              <span className="inline-flex items-center text-muted-foreground">
                {c.state}
              </span>
              {c.tip}
            </div>
          ))}
        </div>
      )}
    </aside>
  );
}

function ListBlock({
  icon,
  title,
  sub,
  muted,
  onTitle,
  aside,
  seeAll,
  empty,
  children,
}: {
  icon: ReactNode;
  title: string;
  sub: ReactNode;
  muted?: boolean;
  /** The title opens the full list. */
  onTitle?: () => void;
  /** The title line's right side, e.g. context cost. */
  aside?: ReactNode;
  /** A last row, styled apart, that opens the full list. */
  seeAll?: string;
  /** Nothing to list yet: this line, in the list's place and room. */
  empty?: string;
  children?: ReactNode;
}) {
  const titleClass = cn(
    "truncate text-sm font-semibold tracking-tight tabular-nums",
    muted && "text-muted-foreground",
  );
  return (
    <div>
      <div className="flex min-w-0 items-center gap-2.5">
        <ChipIcon>{icon}</ChipIcon>
        <span className="flex min-w-0 flex-1 flex-col items-start">
          {/* The aside shares only the title's line, so the subtitle keeps
              the full width; in a narrow column it wraps under the title,
              still on the right. Only the title opens the list. */}
          <span className="flex w-full min-w-0 flex-wrap items-center justify-between gap-x-2">
            {onTitle ? (
              <UnstyledButton
                type="button"
                onClick={onTitle}
                className={cn(
                  titleClass,
                  "min-w-0 rounded-sm text-left hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                )}
              >
                {title}
              </UnstyledButton>
            ) : (
              <span className={titleClass}>{title}</span>
            )}
            {aside && (
              <span className="ml-auto shrink-0 text-xs whitespace-nowrap">
                {aside}
              </span>
            )}
          </span>
          <span
            title={typeof sub === "string" ? sub : undefined}
            className={cn(
              "max-w-full truncate text-xs text-muted-foreground",
              // A longer line wraps rather than hide what it says.
              typeof sub !== "string" &&
                "flex min-w-0 flex-wrap items-center gap-x-2.5 whitespace-normal",
            )}
          >
            {sub}
          </span>
        </span>
      </div>
      {(children || seeAll || empty) && (
        // Room for every row plus See all, filled or not.
        <div
          className={cn(
            "mt-2 min-h-[8.375rem] border-t pt-1 pl-1 text-xs transition-opacity",
            muted && !empty && "opacity-50",
          )}
        >
          {empty && (
            <p className="py-1 pr-2 leading-relaxed text-muted-foreground">
              {empty}
            </p>
          )}
          {children}
          {seeAll && onTitle && (
            <TextButton
              onClick={onTitle}
              className="mt-0.5 inline-flex h-6.5 items-center text-muted-foreground"
            >
              {seeAll}
            </TextButton>
          )}
        </div>
      )}
    </div>
  );
}

function ListRow({
  onClick,
  title,
  children,
}: {
  onClick: () => void;
  title: string;
  children: ReactNode;
}) {
  return (
    <UnstyledButton
      type="button"
      onClick={onClick}
      title={title}
      className="group/row -mx-1.5 flex h-6.5 w-[calc(100%+0.75rem)] min-w-0 items-center gap-2 rounded-md px-1.5 text-left hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      {children}
      <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/60 transition-transform group-hover/row:text-foreground motion-safe:group-hover/row:translate-x-0.5" />
    </UnstyledButton>
  );
}

/** What the included tools cost in context, beside the servers' header. */
function ToolLoadingNote({
  clientId,
  progressive,
  startingTools,
  tools,
  tokens,
  count,
}: {
  clientId: string;
  progressive: boolean;
  startingTools: StartingTools | null;
  tools: number;
  /** Observed or estimated tokens of the tool list the agent starts with. */
  tokens: number | null;
  count: NonNullable<ConnectPageData["toolTokens"]>["count"];
}) {
  // The rounded count stays compact; the tooltip identifies its source.
  const label =
    tokens !== null
      ? approxTokens(tokens)
      : progressive
        ? "Tools load on demand"
        : `All ${fmt(tools)} ${plural(tools, "tool")} load when a session starts`;
  return (
    <span className="inline-flex items-center gap-1 text-muted-foreground">
      <Gauge className="size-3.5 shrink-0" />
      {label}
      <InfoTip label="How tools load">
        {progressive
          ? startingToolsSentence(tools, startingTools)
          : `All ${fmt(tools)} ${plural(tools, "tool")} load at the start of each session. More tools take more of your agent's working memory.`}
        <span hidden={tokens === null}>
          {" "}
          {count?.source === "claude-provider"
            ? `Last matching provider count for ${count.model}, observed ${new Date(count.observedAt).toLocaleString()}. Other connections and tools loaded during your session can change the count.`
            : clientId === "claude-code"
              ? "Uses Claude Code's local fallback estimate until a matching provider count passes through the LLM proxy. Its model, tool search settings, and other connections can change the count."
              : "Estimated from this gateway's tool definitions. Your agent's formatting, model, and other connections can change the count."}
        </span>
      </InfoTip>
    </span>
  );
}

/**
 * How many tools a progressive gateway starts with, and why it is more than
 * search_tools and run_tool when it lists tools that must be callable at once.
 */
function startingToolsSentence(
  tools: number,
  startingTools: StartingTools | null,
): string {
  const start = `Your agent starts with ${fmt(tools)} ${plural(tools, "tool")}`;
  if (!startingTools || startingTools.discovery === 0)
    return `${start} and finds more when a task needs them.`;
  const extras = [
    startingTools.controls > 0 &&
      `${fmt(startingTools.controls)} for questions and guardrail recovery`,
    startingTools.apps > 0 &&
      `${fmt(startingTools.apps)} that open an app's interface, which clients must see up front`,
  ].filter((part): part is string => !!part);
  const discovery =
    "search_tools and run_tool, which find every other tool when a task needs it";
  return extras.length === 0
    ? `${start}: ${discovery}.`
    : `${start}: ${discovery}, plus ${extras.join(" and ")}.`;
}

/** The gateway the admin picked, then the lists; empty states in words. */
function cardIntro(
  data: ConnectPageData,
  servers: ConnectServer[],
  /** Skills and plugins included. */
  extras: number,
): ReactNode {
  if (servers.length > 0 || extras > 0)
    return data.gateway ? (
      <>
        Connects to{" "}
        <GatewayLink gateway={data.gateway} className="font-semibold" />, which
        gives it:
      </>
    ) : (
      "Connects to your organization's gateway, which gives it:"
    );
  if (data.servers.length === 0)
    return "Your agent gets your company's tools here as soon as your admin adds them.";
  return "You left out every tool and skill, so your agent gets nothing yet.";
}

/** A status tooltip explaining why this state applies. */
function TipBody({ reason }: { reason: string }) {
  return <span className="block">{reason}</span>;
}

function InfoTip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <UnstyledButton
          type="button"
          aria-label={label}
          className="inline-grid size-4 shrink-0 place-items-center rounded-full text-muted-foreground/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <Info className="size-3" />
        </UnstyledButton>
      </TooltipTrigger>
      <TooltipContent className="max-w-60">{children}</TooltipContent>
    </Tooltip>
  );
}

// === Loading ===

function LoadingState() {
  return (
    <div className="mx-auto w-full max-w-7xl px-6 pt-18 md:px-10 lg:px-14">
      <div className="flex flex-col items-center gap-3">
        <Skeleton className="h-12 w-[36rem] max-w-full" />
        <Skeleton className="h-5 w-[30rem] max-w-full" />
      </div>
      <Skeleton className="mt-14 h-24 rounded-xl" />
      <Skeleton className="mt-9 h-56 rounded-3xl" />
      <Skeleton className="mt-9 h-36 rounded-3xl" />
    </div>
  );
}
