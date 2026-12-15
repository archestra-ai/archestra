"use client";

// The Connect page's parts for an app that the `archestra` program sets up
// (design §9.6): the card of its own for the program's download, for a
// system the person picks, the download of the file that names this
// deployment (its profile), and the buttons and links that start the program
// with an `archestra://` link.

import { ChevronDown, Download, SquareTerminal } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  ButtonGroup,
  ButtonGroupSeparator,
} from "@/components/ui/button-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { installCliCommand } from "@/lib/mcp/mcp-bridge-command";
import {
  OneOf,
  ScriptBlock,
  SetupActionRow,
  TextButton,
  useCopy,
} from "./connect-page-parts";
import {
  type AppTarget,
  CONTEXT_FILE_DOWNLOAD_PATH,
  contextFileName,
  defaultProgramTarget,
  isServedApp,
  PROGRAM_FIRST_START_COMMAND,
  PROGRAM_NAME,
  PROGRAM_TARGETS,
  programDownload,
  type ProgramTarget,
  programTargetOs,
} from "./connect-program.utils";
import { Band, StepHeading } from "./connect-step-parts";
import { OsLogo } from "./os-logos";
import { detectPlatform } from "./platform.utils";

/**
 * The system the program is downloaded for: this browser's, until the person
 * picks another. A browser that tells its processor (Chromium's client hints)
 * refines the first guess, unless the person already picked. The third value
 * says whether the browser told its processor.
 */
export function useProgramTarget(): [
  ProgramTarget,
  (target: ProgramTarget) => void,
  boolean,
] {
  const [target, setTarget] = useState<ProgramTarget>(() =>
    defaultProgramTarget({ platform: detectPlatform(), architecture: null }),
  );
  const [known, setKnown] = useState(false);
  const picked = useRef(false);
  useEffect(() => {
    const hints = (
      navigator as Navigator & {
        userAgentData?: {
          getHighEntropyValues?: (
            hints: string[],
          ) => Promise<{ architecture?: string }>;
        };
      }
    ).userAgentData;
    if (!hints?.getHighEntropyValues) return;
    let current = true;
    hints
      .getHighEntropyValues(["architecture"])
      .then((values) => {
        if (!current || picked.current) return;
        if (values.architecture) setKnown(true);
        setTarget(
          defaultProgramTarget({
            platform: detectPlatform(),
            architecture: values.architecture ?? null,
          }),
        );
      })
      // Without the hint the first guess stands.
      .catch(() => {});
    return () => {
      current = false;
    };
  }, []);
  return [
    target,
    (next) => {
      picked.current = true;
      setTarget(next);
    },
    known,
  ];
}

/**
 * The card of its own for the program's download, above the setup card: the
 * one download of the program on the page, for the system the person picks,
 * and, after a download from this page, how to start it where a click on the
 * browser's download does not: the app on macOS, the command that starts the
 * file on Linux (and on macOS where the deployment serves no app). Its switch
 * shows the CLI's install command in place of the download.
 */
export function ProgramDownloadTile({
  appName,
  addLink,
  target,
  onTargetChange,
  processorKnown,
  appTargets,
  clickRun,
  downloaded,
  onDownload,
  cli,
  onCliChange,
  installAddsContext,
  dim,
}: {
  /** The deployment's name, for the note on the file that names it. */
  appName: string;
  /**
   * The `archestra://` link that adds this deployment to the program a
   * person already has, where the page offers the program's links.
   */
  addLink?: string;
  target: ProgramTarget;
  onTargetChange: (target: ProgramTarget) => void;
  /** The browser told its processor: the target is not a guess. */
  processorKnown: boolean;
  /** The Macs the deployment serves the app for. */
  appTargets: readonly AppTarget[];
  /**
   * The run of the Connect click while it waits: the download names it, so
   * the program's first start connects without a second click.
   */
  clickRun?: string;
  /** What this page downloaded, while its first start is still to come. */
  downloaded: ProgramTarget | null;
  /** The person downloaded with the card's button. */
  onDownload: (target: ProgramTarget) => void;
  /** The person installs the CLI with a terminal command instead. */
  cli: boolean;
  onCliChange: (cli: boolean) => void;
  /** The served program adds this deployment at its install: one command. */
  installAddsContext: boolean;
  dim?: boolean;
}) {
  const appHeading = `Download ${PROGRAM_NAME} desktop app`;
  const cliHeading = `Install ${PROGRAM_NAME} CLI`;
  const file = programDownload({ target, appTargets, run: clickRun });
  // A Mac whose browser does not tell its processor gets the Apple silicon
  // download: the Intel one is a line away.
  const intel: ProgramTarget = "darwin-x86_64";
  const offerIntel =
    !processorKnown &&
    target === "darwin-arm64" &&
    detectPlatform() === "macos";
  const intelFile = programDownload({
    target: intel,
    appTargets,
    run: clickRun,
  });
  return (
    <Band label={cli ? cliHeading : appHeading} dim={dim}>
      {/* The heading's line, as in the setup card: at its right end, the
          other way in. The two texts of each share a box of the longer
          one's width, so the switch moves nothing. */}
      <div className="flex min-h-9 flex-wrap items-center justify-between gap-3">
        <OneOf shown={cli ? 1 : 0}>
          <StepHeading
            step={appHeading}
            mark={<Download strokeWidth={2.5} />}
          />
          <StepHeading
            step={cliHeading}
            mark={<SquareTerminal strokeWidth={2.5} />}
          />
        </OneOf>
        <TextButton
          onClick={() => onCliChange(!cli)}
          className="text-xs text-muted-foreground"
        >
          <OneOf inline className="justify-items-end" shown={cli ? 1 : 0}>
            <span>Or install with the CLI</span>
            <span>Or download the desktop app</span>
          </OneOf>
        </TextButton>
      </div>
      {cli ? (
        <CliInstall
          addsContext={installAddsContext}
          windows={programTargetOs(target) === "windows"}
        />
      ) : (
        <>
          {/* The box of the next cards: the text at the left, the action at the right. */}
          <div className="@container mt-2">
            <SetupActionRow wide compact>
              <Download
                aria-hidden
                className="size-4 shrink-0 text-muted-foreground"
              />
              <span className="min-w-0 flex-1 text-sm text-muted-foreground">
                {`Install it on your computer to easily connect your agents to ${appName} and control your connections.`}
              </span>
              {/* One button in two parts: its body downloads for the system
                  that it names, and the arrow after the line picks another. */}
              <ButtonGroup className="w-full @3xl:w-auto">
                <Button asChild className="flex-1">
                  <a
                    href={file.href}
                    download={file.fileName}
                    onClick={() => onDownload(target)}
                  >
                    <Download />
                    {/* The space is for the name that a screen reader says. */}
                    <span>Download for</span>{" "}
                    <ProgramTargetName target={target} />
                  </a>
                </Button>
                <ButtonGroupSeparator className="bg-[color-mix(in_oklab,var(--primary-foreground)_30%,var(--primary))]" />
                <ProgramTargetSelect
                  target={target}
                  onTargetChange={onTargetChange}
                />
              </ButtonGroup>
            </SetupActionRow>
          </div>
          {offerIntel && (
            <p className="mt-2 px-1 text-xs text-muted-foreground">
              On an Intel Mac?{" "}
              <a
                href={intelFile.href}
                download={intelFile.fileName}
                className={TEXT_LINK}
                onClick={() => {
                  onTargetChange(intel);
                  onDownload(intel);
                }}
              >
                Download the Intel version
              </a>
            </p>
          )}
          {/* A person who has the program gets this deployment by a link
              where the program takes links, and by its profile anywhere. */}
          <p className="mt-2 px-1 text-xs text-muted-foreground">
            {addLink ? (
              <span>
                Already have the app?{" "}
                <a
                  href={addLink}
                  className={TEXT_LINK}
                  onClick={(event) => {
                    event.preventDefault();
                    openProgramLink(addLink);
                  }}
                >
                  Add this deployment to it
                </a>
                , or{" "}
                <ProfileDownloadLink>download its profile</ProfileDownloadLink>.
              </span>
            ) : (
              <span>
                Already have the app?{" "}
                <ProfileDownloadLink>
                  Download the profile of this deployment
                </ProfileDownloadLink>
                .
              </span>
            )}
          </p>
          {/* Windows opens the file from the browser's downloads, which the
              browser shows by itself. A Mac opens the app from the Downloads
              folder, unpacked first where the browser left the zip. Linux, and
              a Mac where the deployment serves no app, open no downloaded
              program with a click: one line in a terminal starts the file. */}
          {downloaded &&
            (isServedApp(downloaded, appTargets) ? (
              <OpenMacApp />
            ) : (
              programTargetOs(downloaded) !== "windows" && (
                <FirstStart appName={appName} />
              )
            ))}
        </>
      )}
    </Band>
  );
}

/**
 * The CLI's install, for a person who prefers a terminal to the download:
 * one command for macOS and Linux, one for PowerShell on Windows. It installs
 * the program and adds this deployment to it, so the setup card's command
 * finds the deployment in a new terminal.
 */
/** `windows`: the system picked for the download, the command's first one. */
function CliInstall({
  addsContext,
  windows: windowsTarget,
}: {
  addsContext: boolean;
  windows: boolean;
}) {
  const [windows, setWindows] = useState(windowsTarget);
  const { copied, copy } = useCopy();
  const command = installCliCommand(
    window.location.origin,
    windows,
    addsContext,
  );
  return (
    <>
      <ScriptBlock
        command={command}
        copied={copied}
        disabled={false}
        onCopy={() => copy(command)}
      />
      <div className="mt-2 flex flex-wrap items-start justify-between gap-x-8 gap-y-2 px-1 text-xs text-muted-foreground">
        <p>
          Run it in a terminal. It installs the CLI and adds this deployment to
          it. Then run the command below in a new terminal.
        </p>
        <TextButton onClick={() => setWindows(!windows)}>
          <OneOf inline className="justify-items-end" shown={windows ? 0 : 1}>
            <span>Use the macOS / Linux command</span>
            <span>Use the Windows command</span>
          </OneOf>
        </TextButton>
      </div>
    </>
  );
}

/**
 * A link in a line of text that saves the profile of this deployment:
 * the context file, which names it for the program.
 */
export function ProfileDownloadLink({ children }: { children: ReactNode }) {
  return (
    <a
      href={CONTEXT_FILE_DOWNLOAD_PATH}
      download={contextFileName()}
      className={TEXT_LINK}
    >
      {children}
    </a>
  );
}

/**
 * What copying the downloaded program's command also does, and the file's
 * own download for a person who types the command instead.
 */
function ContextFileNote({ appName }: { appName: string }) {
  const fileName = contextFileName();
  return (
    <p>
      {`Copying the command also saves ${fileName} to your Downloads folder. It tells the app which ${appName} this is.`}{" "}
      <a
        href={CONTEXT_FILE_DOWNLOAD_PATH}
        download={contextFileName()}
        className="whitespace-nowrap underline decoration-muted-foreground/40 underline-offset-4 hover:text-foreground"
      >
        {`Download ${fileName}`}
      </a>
    </p>
  );
}

/**
 * Saves the context file, which names this deployment for
 * the downloaded program, once while the download card shows its command.
 * The card calls it when the person copies that command: a gesture of its
 * own, after the Download click. Chromium lets one download through per
 * gesture and asks before a second ("Download multiple files"), so neither
 * file meets that question.
 */
function useSaveContextFileOnce(): () => void {
  const saved = useRef(false);
  return () => {
    if (saved.current) return;
    saved.current = true;
    // In a task of its own: the copy never waits for it.
    window.setTimeout(saveContextFile);
  };
}

/**
 * A button that starts the program on this computer with an `archestra://`
 * link: the browser asks first, then the program runs in a terminal window.
 * A browser shows nothing at all for a link that no program takes, so after a
 * click a line says what to do when nothing opened.
 */
export function ProgramLinkButton({
  link,
  icon,
  label,
  note,
  nothingOpened,
  variant = "default",
  onOpen,
}: {
  link: string;
  icon: ReactNode;
  label: string;
  /** What the click does, under the button. */
  note: string;
  /** Under the note after a click, for a computer where nothing opened. */
  nothingOpened: string;
  variant?: "default" | "outline";
  onOpen?: () => void;
}) {
  const [opened, setOpened] = useState(false);
  return (
    <div className="space-y-1.5">
      <Button asChild size="sm" variant={variant}>
        <a
          href={link}
          onClick={(event) => {
            event.preventDefault();
            openProgramLink(link);
            setOpened(true);
            onOpen?.();
          }}
        >
          {icon}
          <span>{label}</span>
        </a>
      </Button>
      <p className="text-xs text-muted-foreground">{note}</p>
      {opened && (
        <p className="text-xs text-muted-foreground">{nothingOpened}</p>
      )}
    </div>
  );
}

// ===

/** A link in a line of muted text, as the page's text buttons look. */
const TEXT_LINK =
  "rounded-sm underline decoration-muted-foreground/40 underline-offset-4 hover:text-foreground hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";

/**
 * A system the program is downloaded for. The logo of the system stands in
 * place of its name, which stays in the text for a screen reader, and the
 * processor is in words.
 */
function ProgramTargetName({ target }: { target: ProgramTarget }) {
  const option =
    PROGRAM_TARGETS.find((entry) => entry.id === target) ?? PROGRAM_TARGETS[0];
  return (
    <span className="flex items-center gap-2">
      <OsLogo os={option.os} className="size-4" />
      <span>
        <span className="sr-only">{option.system},</span> {option.processor}
      </span>
    </span>
  );
}

/**
 * The arrow part of the download button: it opens the systems that the
 * program is downloaded for. The system that is picked shows in the body of
 * the button, so here it is in the text for a screen reader only.
 */
function ProgramTargetSelect({
  target,
  onTargetChange,
}: {
  target: ProgramTarget;
  onTargetChange: (target: ProgramTarget) => void;
}) {
  return (
    <Select
      value={target}
      onValueChange={(value) => onTargetChange(value as ProgramTarget)}
    >
      <SelectTrigger asChild aria-label="Download for">
        <Button>
          <span className="sr-only">
            <SelectValue />
          </span>
          <ChevronDown />
        </Button>
      </SelectTrigger>
      <SelectContent position="popper" align="end">
        {PROGRAM_TARGETS.map((option) => (
          <SelectItem key={option.id} value={option.id}>
            <ProgramTargetName target={option.id} />
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/**
 * Where the downloaded app is on a Mac, in the words of the browser that
 * saved it: Safari unpacks a zip by itself, Chrome and Firefox leave it.
 * macOS asks once before it opens an app from the internet.
 */
function OpenMacApp() {
  const zip = `${PROGRAM_NAME}.zip`;
  return (
    <p className="mt-3 px-1 text-sm">
      {unpacksDownloads()
        ? `Double-click ${PROGRAM_NAME} in your Downloads folder.`
        : `Double-click ${zip} in your Downloads folder, then double-click ${PROGRAM_NAME}.`}{" "}
      When macOS asks, choose Open.
    </p>
  );
}

/**
 * Whether this browser unpacks a downloaded zip by itself: Safari does, by
 * its default "Open safe files after downloading". Chromium and Firefox
 * builds on a Mac name themselves in the user agent; Safari does not.
 */
function unpacksDownloads(): boolean {
  const agent = navigator.userAgent;
  return (
    /Macintosh/.test(agent) &&
    !/Chrome|Chromium|CriOS|Edg|Firefox|FxiOS|OPR/.test(agent)
  );
}

/**
 * The first start of the downloaded file on macOS and Linux: the one line
 * that makes it executable and sets the program up.
 */
function FirstStart({ appName }: { appName: string }) {
  const { copied, copy } = useCopy();
  const saveContextFile = useSaveContextFileOnce();
  return (
    <div className="mt-3">
      <p className="px-1 text-sm">
        Start the file you downloaded once, in a terminal:
      </p>
      <ScriptBlock
        command={PROGRAM_FIRST_START_COMMAND}
        copied={copied}
        disabled={false}
        onCopy={async () => {
          if (await copy(PROGRAM_FIRST_START_COMMAND)) saveContextFile();
        }}
        onSelectionCopy={saveContextFile}
      />
      <div className="mt-2 space-y-1 px-1 text-xs text-muted-foreground">
        <ContextFileNote appName={appName} />
        <p>
          If your browser saved the file as archestra (1), change the name in
          the command.
        </p>
      </div>
    </div>
  );
}

/**
 * Opens an `archestra://` link from a hidden frame, so that the page stays
 * whatever the browser makes of the link: a page that itself goes to a link
 * no program takes can end on the browser's error page. The browser asks to
 * open the program for the frame's link as it does for the page's own, and
 * the click lets the frame start it. The frame goes after a while; a
 * question the browser still shows stays.
 */
export function openProgramLink(link: string) {
  const frame = document.createElement("iframe");
  frame.hidden = true;
  frame.src = link;
  document.body.append(frame);
  window.setTimeout(() => frame.remove(), 10_000);
}

/** Saves a file from this deployment by a hidden link's click. */
export function saveFile(href: string, fileName: string) {
  const link = document.createElement("a");
  link.href = href;
  link.download = fileName;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
}

function saveContextFile() {
  saveFile(CONTEXT_FILE_DOWNLOAD_PATH, contextFileName());
}
