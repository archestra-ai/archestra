"use client";

// "Get the app": the one way in on the Connect page. Two steps, on the
// reader's computer: put the app there, then let it sign in. The app then
// connects the agents it finds, by itself.

import { Download, Loader2, PlugZap, SquareTerminal } from "lucide-react";
import { useRef, useState } from "react";
import { StandardDialog } from "@/components/standard-dialog";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { ConnectManifest } from "@/lib/connect-program.query";
import { typeRole } from "@/lib/design/type-scale";
import { installCliCommand } from "@/lib/mcp/mcp-bridge-command";
import { cn } from "@/lib/utils/tailwind";
import { ScriptBlock, useCopy } from "../connect-page-parts";
import {
  CONTEXT_FILE_DOWNLOAD_PATH,
  connectComputerLink,
  contextFileName,
  installAddsContext,
  isServedApp,
  offersProgramLinks,
  PROGRAM_FIRST_START_COMMAND,
  PROGRAM_NAME,
  type ProgramTarget,
  programDownload,
  programTargetOs,
} from "../connect-program.utils";
import { detectPlatform } from "../platform.utils";
import { PlatformSelect } from "./platform-select";

export function GetAppDialog({
  open,
  onOpenChange,
  appName,
  manifest,
  target,
  onTargetChange,
  processorKnown,
  watching,
  onStarted,
  terminal,
  onTerminalChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The deployment's name. */
  appName: string;
  manifest: ConnectManifest;
  target: ProgramTarget;
  onTargetChange: (target: ProgramTarget) => void;
  /** The browser told its processor: the target is not a guess. */
  processorKnown: boolean;
  /** The page is asking whether the app signed in. */
  watching: boolean;
  /** The reader took a step here: the page watches for the app. */
  onStarted: () => void;
  /** The steps install with the CLI instead of the download. */
  terminal: boolean;
  onTerminalChange: (terminal: boolean) => void;
}) {
  const os = programTargetOs(target);
  return (
    <StandardDialog
      open={open}
      onOpenChange={onOpenChange}
      size="medium"
      title={`Get the ${PROGRAM_NAME} app`}
      description={`It runs on your computer, signs in once and connects your agents to ${appName}.`}
      footer={
        <div className="flex w-full items-center justify-between gap-3">
          <output className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
            {watching && (
              <Loader2 aria-hidden className="size-4 shrink-0 animate-spin" />
            )}
            {watching && <span>Waiting for the app to sign in…</span>}
          </output>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </div>
      }
    >
      {/* The two ways to put the app on the computer. */}
      <Tabs
        value={terminal ? "cli" : "app"}
        onValueChange={(value) => onTerminalChange(value === "cli")}
        className="mb-5"
      >
        <TabsList>
          <TabsTrigger value="app">
            <Download />
            Desktop app
          </TabsTrigger>
          <TabsTrigger value="cli">
            <SquareTerminal />
            CLI
          </TabsTrigger>
        </TabsList>
      </Tabs>
      <ol className="space-y-6">
        <Step
          number={1}
          title={terminal ? "Install with the CLI" : "Download and open it"}
        >
          {terminal ? (
            <TerminalInstall
              addsContext={installAddsContext(manifest)}
              windows={os === "windows"}
              onCopy={onStarted}
            />
          ) : (
            <AppDownload
              appName={appName}
              manifest={manifest}
              target={target}
              onTargetChange={onTargetChange}
              processorKnown={processorKnown}
              onDownload={onStarted}
            />
          )}
        </Step>
        <Step number={2} title="Connect this computer">
          {terminal ? (
            <p className="text-sm text-muted-foreground">
              Run <Code>archestra login</Code> in a new terminal. It opens a
              browser tab where you approve the sign-in. The app then connects
              the agents on this computer by itself.
            </p>
          ) : (
            <ConnectComputer manifest={manifest} onOpen={onStarted} />
          )}
        </Step>
      </ol>
    </StandardDialog>
  );
}

/** The download of the app for one system, with how to open what it saved. */
export function appDownloadOf(
  manifest: ConnectManifest,
  target: ProgramTarget,
) {
  return programDownload({ target, appTargets: manifest.appTargets });
}

// === Step 1 ===

function AppDownload({
  appName,
  manifest,
  target,
  onTargetChange,
  processorKnown,
  onDownload,
}: {
  appName: string;
  manifest: ConnectManifest;
  target: ProgramTarget;
  onTargetChange: (target: ProgramTarget) => void;
  processorKnown: boolean;
  onDownload: () => void;
}) {
  const file = appDownloadOf(manifest, target);
  // A Mac whose browser does not tell its processor gets the Apple silicon
  // download: the Intel one is a line away.
  const intel: ProgramTarget = "darwin-x86_64";
  const offerIntel =
    !processorKnown &&
    target === "darwin-arm64" &&
    detectPlatform() === "macos";
  const intelFile = appDownloadOf(manifest, intel);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <PlatformSelect target={target} onTargetChange={onTargetChange} />
        <Button asChild>
          <a href={file.href} download={file.fileName} onClick={onDownload}>
            <Download />
            <span>Download</span>
          </a>
        </Button>
      </div>
      {offerIntel && (
        <p className="text-sm text-muted-foreground">
          On an Intel Mac?{" "}
          <a
            href={intelFile.href}
            download={intelFile.fileName}
            className={TEXT_LINK}
            onClick={() => {
              onTargetChange(intel);
              onDownload();
            }}
          >
            Download the Intel version
          </a>
        </p>
      )}
      {/* A Mac opens the app from the disk image that the browser left in the
          Downloads folder. Windows opens the file from the browser's
          downloads. Linux, and a Mac where the deployment serves no app, open
          no downloaded program with a click: one line in a terminal starts
          the file. */}
      {isServedApp(target, manifest.appTargets) ? (
        <p className="text-sm text-muted-foreground">
          {`Double-click ${PROGRAM_NAME}.dmg in your Downloads folder, drag ${PROGRAM_NAME} to Applications, then open it from there. When macOS asks, choose Open.`}
        </p>
      ) : programTargetOs(target) === "windows" ? (
        <p className="text-sm text-muted-foreground">
          Open archestra.exe from your browser's downloads.
        </p>
      ) : (
        <FirstStart appName={appName} />
      )}
    </div>
  );
}

/**
 * The first start of the downloaded file on macOS and Linux: the one line
 * that makes it executable and sets the app up. Copying it also saves the
 * file that names this deployment beside the download, in a gesture of its
 * own: a browser asks before a second download in one click.
 */
function FirstStart({ appName }: { appName: string }) {
  const { copied, copy } = useCopy();
  const saved = useRef(false);
  const saveProfile = () => {
    if (saved.current) return;
    saved.current = true;
    // In a task of its own: the copy never waits for it.
    window.setTimeout(() =>
      saveFile(CONTEXT_FILE_DOWNLOAD_PATH, contextFileName()),
    );
  };
  return (
    <div>
      <p className="text-sm text-muted-foreground">
        Then start the file once, in a terminal:
      </p>
      <ScriptBlock
        command={PROGRAM_FIRST_START_COMMAND}
        copied={copied}
        disabled={false}
        className={WRAPPED_COMMAND}
        onCopy={async () => {
          if (await copy(PROGRAM_FIRST_START_COMMAND)) saveProfile();
        }}
        onSelectionCopy={saveProfile}
      />
      <p className="mt-2 text-sm text-muted-foreground">
        {`Copying the command also saves ${contextFileName()} to your Downloads folder. It tells the app which ${appName} this is.`}
      </p>
    </div>
  );
}

/**
 * The install for a person who prefers a terminal to the download: one
 * command for macOS and Linux, one for PowerShell on Windows. It installs the
 * app and adds this deployment to it. `windows`: the system picked for the
 * download, the command's first one.
 */
function TerminalInstall({
  addsContext,
  windows: windowsTarget,
  onCopy,
}: {
  addsContext: boolean;
  windows: boolean;
  onCopy: () => void;
}) {
  const [windows, setWindows] = useState(windowsTarget);
  const { copied, copy } = useCopy();
  const command = installCliCommand(
    window.location.origin,
    windows,
    addsContext,
  );
  return (
    <div className="space-y-3">
      <Tabs
        value={windows ? "windows" : "posix"}
        onValueChange={(value) => setWindows(value === "windows")}
      >
        <TabsList>
          <TabsTrigger value="posix">macOS and Linux</TabsTrigger>
          <TabsTrigger value="windows">Windows</TabsTrigger>
        </TabsList>
      </Tabs>
      <ScriptBlock
        command={command}
        copied={copied}
        disabled={false}
        className={cn("mt-0", WRAPPED_COMMAND)}
        onCopy={async () => {
          if (await copy(command)) onCopy();
        }}
        onSelectionCopy={onCopy}
      />
    </div>
  );
}

// === Step 2 ===

/**
 * The app learns this deployment from an `archestra://` link, signs in with
 * one approval in the browser, and connects the agents it finds. A browser
 * shows nothing at all for a link that no program takes, so after a click a
 * line says what to do when nothing opened. Where the served app takes no
 * links, the reader adds the deployment with its profile.
 */
function ConnectComputer({
  manifest,
  onOpen,
}: {
  manifest: ConnectManifest;
  onOpen: () => void;
}) {
  const [opened, setOpened] = useState(false);
  if (!offersProgramLinks({ manifest, platform: detectPlatform() }))
    return (
      <p className="text-sm text-muted-foreground">
        <a
          href={CONTEXT_FILE_DOWNLOAD_PATH}
          download={contextFileName()}
          className={TEXT_LINK}
          onClick={onOpen}
        >
          Download the profile of this deployment
        </a>
        , add it from the app's icon under Manage hosts, then choose Log in
        there.
      </p>
    );
  const link = connectComputerLink(window.location.origin);
  return (
    <div className="space-y-3">
      <Button asChild variant="outline">
        <a
          href={link}
          onClick={(event) => {
            event.preventDefault();
            openProgramLink(link);
            setOpened(true);
            onOpen();
          }}
        >
          <PlugZap />
          <span>Connect this computer</span>
        </a>
      </Button>
      <p className="text-sm text-muted-foreground">
        Your browser asks to open the app. The app opens a tab where you approve
        the sign-in, then connects the agents on this computer by itself.
      </p>
      {opened && (
        <p className="text-sm text-muted-foreground">
          Nothing opened? Start the app first, then press the button again.
        </p>
      )}
    </div>
  );
}

// === Parts ===

function Step({
  number,
  title,
  children,
}: {
  number: number;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <li className="flex gap-3">
      <span
        aria-hidden
        className="mt-px grid size-6 shrink-0 place-items-center rounded-full border text-xs font-semibold text-muted-foreground"
      >
        {number}
      </span>
      <div className="min-w-0 flex-1">
        <h3
          className={cn(typeRole({ role: "section-title" }), "mb-3 leading-6")}
        >
          {title}
        </h3>
        {children}
      </div>
    </li>
  );
}

function Code({ children }: { children: React.ReactNode }) {
  return (
    <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em] text-foreground">
      {children}
    </code>
  );
}

/** A command in the dialog wraps at its width, clear of the Copy button. */
const WRAPPED_COMMAND =
  "[&>pre]:whitespace-pre-wrap [&>pre]:[overflow-wrap:anywhere]";

/** A link in a line of muted text. */
const TEXT_LINK =
  "rounded-sm underline decoration-muted-foreground/40 underline-offset-4 hover:text-foreground hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";

/**
 * Opens an `archestra://` link from a hidden frame, so that the page stays
 * whatever the browser makes of the link: a page that itself goes to a link
 * no program takes can end on the browser's error page. The browser asks to
 * open the app for the frame's link as it does for the page's own, and the
 * click lets the frame start it. The frame goes after a while; a question the
 * browser still shows stays.
 */
function openProgramLink(link: string) {
  const frame = document.createElement("iframe");
  frame.hidden = true;
  frame.src = link;
  document.body.append(frame);
  window.setTimeout(() => frame.remove(), 10_000);
}

/** Saves a file from this deployment by a hidden link's click. */
function saveFile(href: string, fileName: string) {
  const link = document.createElement("a");
  link.href = href;
  link.download = fileName;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
}
