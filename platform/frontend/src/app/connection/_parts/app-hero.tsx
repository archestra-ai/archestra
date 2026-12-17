"use client";

// The hero of the Connect page: one action, the app. Before the app signs in
// it offers the download, with the CLI's one command a switch away in the
// same card; after, it says the app is connected and offers the download for
// another computer.

import {
  CircleCheck,
  Download,
  Info,
  Settings,
  SquareTerminal,
} from "lucide-react";
import { useEffect, useState } from "react";
import Link from "@/components/link";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import type { ConnectManifest } from "@/lib/connect-program.query";
import { loginCommand } from "@/lib/mcp/mcp-bridge-command";
import { cn } from "@/lib/utils/tailwind";
import { ClientIcon } from "../client-icon";
import type { ConnectClient } from "../clients";
import { OneOf, ScriptBlock, useCopy } from "../connect-page-parts";
import {
  CONTEXT_FILE_DOWNLOAD_PATH,
  connectComputerLink,
  contextFileName,
  offersProgramLinks,
  PROGRAM_NAME,
  programTargetOs,
} from "../connect-program.utils";
import { ConnectionPlatformToggle } from "../platform-select";
import { detectPlatform } from "../platform.utils";
import { appDownloadOf, GetAppDialog } from "./get-app-dialog";
import { PlatformSelect } from "./platform-select";
import { openProgramLink, TEXT_LINK, WRAPPED_COMMAND } from "./program-link";
import type { ConnectOverview } from "./use-connect-overview";
import { useProgramTarget } from "./use-program-target";

/** The agents the hero draws: the first few the app connects. */
const DRAWN_APPS = 5;

export function AppHero({
  overview,
  appName,
}: {
  overview: ConnectOverview;
  appName: string;
}) {
  const { manifest, appOffered, appSignedIn, apps } = overview;
  const [open, setOpen] = useState(false);
  // The card shows the CLI's install command in place of the download.
  const [cli, setCli] = useState(false);
  const [target, setTarget, processorKnown] = useProgramTarget();
  // The system of the CLI's command: the download's, until the reader picks.
  const [commandWindows, setCommandWindows] = useState<boolean | null>(null);
  const windows = commandWindows ?? programTargetOs(target) === "windows";
  const setWindows = setCommandWindows;
  // The sign-in the reader waited for arrived: the page shows it.
  useEffect(() => {
    if (appSignedIn) setOpen(false);
  }, [appSignedIn]);

  const dialog = manifest && appOffered && (
    <GetAppDialog
      open={open}
      onOpenChange={setOpen}
      appName={appName}
      manifest={manifest}
      target={target}
      onTargetChange={setTarget}
      processorKnown={processorKnown}
      watching={overview.watching}
      onStarted={overview.watchForApp}
    />
  );

  if (appSignedIn)
    return (
      <section
        aria-label={`The ${PROGRAM_NAME} app`}
        className="flex flex-wrap items-center gap-x-6 gap-y-4 rounded-2xl border bg-card px-6 py-5 shadow-xs md:px-8"
      >
        <CircleCheck
          aria-hidden
          className="size-8 shrink-0 text-emerald-600 dark:text-emerald-400"
        />
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-semibold tracking-tight">
            {`The ${PROGRAM_NAME} app is connected`}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {`It connects the agents on your computer to ${appName} by itself and keeps them up to date.`}
          </p>
        </div>
        {dialog && (
          <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
            <Download />
            Get the app for another computer
          </Button>
        )}
        {dialog}
      </section>
    );

  const file = manifest && appOffered ? appDownloadOf(manifest, target) : null;
  return (
    <section
      aria-labelledby="connect-hero-title"
      className="rounded-2xl border bg-card p-6 shadow-xs md:p-10"
    >
      {/* The tile lines up with the text beside it, in a row of their own:
          what the actions under them show does not move it. */}
      <div className="grid items-center gap-8 lg:grid-cols-[minmax(0,1fr)_auto]">
        <div className="min-w-0">
          <p className="text-sm font-medium text-primary">
            One app, every agent
          </p>
          <h2
            id="connect-hero-title"
            className="mt-4 text-2xl font-semibold tracking-tight text-balance md:text-3xl"
          >
            {`Bring the agents on your computer into ${appName}`}
          </h2>
          <p className="mt-4 max-w-2xl text-base leading-relaxed text-foreground/80">
            {`Install the ${PROGRAM_NAME} app. It connects your agents and keeps them up to date with your organization's MCP servers, skills and guardrails.`}
          </p>
        </div>
        {apps.length > 0 && <AppMarks apps={apps} />}
      </div>
      <div className="min-w-0">
        {file && manifest ? (
          <div className="mt-6 max-w-3xl">
            {/* One row in both modes, with the switch at its end: nothing
                moves when the reader switches. */}
            <div className="flex min-h-9 flex-wrap items-center gap-2">
              {cli ? (
                <ConnectionPlatformToggle
                  value={windows ? "windows" : "macos"}
                  onValueChange={(platform) =>
                    setWindows(platform === "windows")
                  }
                  ariaLabel="System of the command"
                  size="default"
                  logosOnly
                />
              ) : (
                // The download for the system beside it, which opens the
                // steps.
                <>
                  <Button asChild>
                    <a
                      href={file.href}
                      download={file.fileName}
                      onClick={() => {
                        setOpen(true);
                        overview.watchForApp();
                      }}
                    >
                      <Download />
                      <span>{`Get the ${PROGRAM_NAME} app`}</span>
                    </a>
                  </Button>
                  <PlatformSelect target={target} onTargetChange={setTarget} />
                </>
              )}
              {/* One button that names the other way. Both names share a
                  box of the longer one's width, so the button is the same
                  size, in the same place, whichever it shows. */}
              <Button
                variant="ghost"
                className="ml-auto"
                onClick={() => setCli(!cli)}
              >
                <OneOf inline shown={cli ? 1 : 0}>
                  <span className="flex items-center justify-center gap-2">
                    <SquareTerminal />
                    <span>CLI installation</span>
                  </span>
                  <span className="flex items-center justify-center gap-2">
                    <Download />
                    <span>Desktop app</span>
                  </span>
                </OneOf>
              </Button>
            </div>
            {cli ? (
              <CliPrompt windows={windows} onCopy={overview.watchForApp} />
            ) : (
              <AlreadyHaveApp
                manifest={manifest}
                onOpen={overview.watchForApp}
              />
            )}
          </div>
        ) : (
          <InlineNotice
            variant="info"
            className="mt-6 max-w-2xl"
            action={
              overview.canManage ? (
                <Button asChild size="xs" variant="outline">
                  <Link href="/settings/connection">
                    <Settings />
                    Settings
                  </Link>
                </Button>
              ) : undefined
            }
          >
            <Info />
            <span className="font-medium">{`The ${PROGRAM_NAME} app is not available here yet`}</span>
            <InlineNoticeText>
              {overview.canManage
                ? "Turn it on in the connection settings."
                : "Ask an admin to turn it on."}
            </InlineNoticeText>
          </InlineNotice>
        )}
      </div>
      {dialog}
    </section>
  );
}

/**
 * The CLI's prompt, in the card where the download was: one command that
 * installs the app and signs it in to this deployment, which connects the
 * agents on the computer. A computer that has the app runs the same command.
 */
function CliPrompt({
  windows,
  onCopy,
}: {
  windows: boolean;
  onCopy: () => void;
}) {
  const { copied, copy } = useCopy();
  const command = loginCommand(window.location.origin, windows);
  return (
    <section aria-label="CLI installation">
      <ScriptBlock
        command={command}
        copied={copied}
        disabled={false}
        className={cn("mt-3", WRAPPED_COMMAND)}
        onCopy={async () => {
          if (await copy(command)) onCopy();
        }}
        onSelectionCopy={onCopy}
      />
    </section>
  );
}

/**
 * For a computer that has the app: the `archestra://` link has it add this
 * deployment, sign in with one approval in the browser, and connect the
 * agents it finds. Where the served app takes no links, the reader adds the
 * deployment with its profile.
 */
function AlreadyHaveApp({
  manifest,
  onOpen,
}: {
  manifest: ConnectManifest;
  onOpen: () => void;
}) {
  const link = connectComputerLink(window.location.origin);
  return (
    <p className="mt-3 text-sm text-muted-foreground">
      <span>Already have the app? </span>
      {offersProgramLinks({ manifest, platform: detectPlatform() }) ? (
        <a
          href={link}
          className={TEXT_LINK}
          onClick={(event) => {
            event.preventDefault();
            openProgramLink(link);
            onOpen();
          }}
        >
          Connect this computer
        </a>
      ) : (
        <a
          href={CONTEXT_FILE_DOWNLOAD_PATH}
          download={contextFileName()}
          className={TEXT_LINK}
          onClick={onOpen}
        >
          Download the profile of this deployment
        </a>
      )}
      <span>.</span>
    </p>
  );
}

/** The marks of the agents the app connects, with a word for the rest. */
function AppMarks({ apps }: { apps: ConnectClient[] }) {
  return (
    <div className="rounded-2xl border bg-muted/40 p-5 lg:w-[22rem]">
      <ul aria-label="Agents the app connects" className="flex gap-2.5">
        {apps.slice(0, DRAWN_APPS).map((app) => (
          <li key={app.id}>
            <ClientIcon client={app} size={44} />
          </li>
        ))}
      </ul>
      <p className="mt-4 text-sm text-muted-foreground">
        Connected as soon as they are on your computer
      </p>
    </div>
  );
}
