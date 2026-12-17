"use client";

// The hero of the Connect page, for a person whose app is not signed in yet:
// one action, the app. It offers the download, with the CLI's one command a
// switch away in the same card. When the app opened the page for its
// sign-in, the card asks to approve it, in the same three lines.

import {
  Check,
  Copy,
  Download,
  Info,
  Settings,
  SquareTerminal,
} from "lucide-react";
import { useState } from "react";
import Link from "@/components/link";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import type { ConnectManifest } from "@/lib/connect-program.query";
import { loginCommand } from "@/lib/mcp/mcp-bridge-command";
import { ClientIcon } from "../client-icon";
import type { ConnectClient } from "../clients";
import { OneOf, useCopy } from "../connect-page-parts";
import {
  CONTEXT_FILE_DOWNLOAD_PATH,
  connectComputerLink,
  contextFileName,
  offersProgramLinks,
  PROGRAM_NAME,
  programDownload,
  programTargetOs,
} from "../connect-program.utils";
import { ConnectionPlatformToggle } from "../platform-select";
import { detectPlatform } from "../platform.utils";
import { HEADLINE, HeadlineSlot } from "./headline-slot";
import { openProgramLink, TEXT_LINK } from "./program-link";
import { SignInApproval, useSignInRequestProblem } from "./sign-in-approval";
import type { ConnectOverview } from "./use-connect-overview";
import { useProgramTarget } from "./use-program-target";

/** The agents the hero draws: the first few the app connects. */
const DRAWN_APPS = 5;

export function AppHero({
  overview,
  appName,
  signInRequest,
  onApproved,
}: {
  overview: ConnectOverview;
  appName: string;
  /** The app's sign-in request that the page was opened for, if any. */
  signInRequest: string | null;
  /** The person approved the request: the app signs in a moment later. */
  onApproved: () => void;
}) {
  const { manifest, appOffered, apps } = overview;
  const [denied, setDenied] = useState(false);
  const unanswerable = useSignInRequestProblem(signInRequest);
  // What the headline says of a request the card cannot approve, or that
  // was denied. The rest of the card stays as it is.
  const problem = denied ? "Sign-in denied" : unanswerable;
  // A request waits for its answer.
  const approving = signInRequest !== null && !problem;
  // The card shows the CLI's install command in place of the download.
  const [cli, setCli] = useState(false);
  const target = useProgramTarget();
  // The system of the CLI's command: the download's, until the reader picks.
  const [commandWindows, setCommandWindows] = useState<boolean | null>(null);
  const windows = commandWindows ?? programTargetOs(target) === "windows";
  // What the page downloads for this system, where it offers the app.
  const file =
    manifest && appOffered
      ? programDownload({ target, appTargets: manifest.appTargets })
      : null;

  const headline = `Bring the agents on your computer into ${appName}`;

  // One structure in every state: a headline, a row of actions and a line
  // of text, with the tile beside them, held at the top. Each state fills
  // the three with its own, so the card keeps its shape and nothing moves.
  return (
    <section
      aria-label={`The ${PROGRAM_NAME} app`}
      className="grid items-start gap-8 rounded-2xl border bg-card p-6 shadow-xs md:p-10 lg:grid-cols-[minmax(0,1fr)_auto]"
    >
      <div className="min-w-0">
        {approving ? (
          <SignInApproval
            requestId={signInRequest}
            headline={headline}
            onApproved={() => {
              overview.watchForApp();
              onApproved();
            }}
            onDenied={() => setDenied(true)}
          />
        ) : (
          <>
            <HeadlineSlot headline={headline}>
              {cli && file ? (
                // The CLI's prompt takes the headline's place.
                <CliPrompt windows={windows} onCopy={overview.watchForApp} />
              ) : (
                <h2 className={HEADLINE}>{problem ?? headline}</h2>
              )}
            </HeadlineSlot>
            {file && manifest ? (
              <div className="mt-6">
                {/* One row in both modes: the download or the command's
                    system, then the switch. The first two share one box,
                    which the system toggle fills, so the switch stays where
                    it is, right beside them. */}
                <div className="flex min-h-9 flex-wrap items-center gap-2">
                  <OneOf shown={cli ? 1 : 0}>
                    {/* The download for this computer's system. */}
                    <Button asChild>
                      <a
                        href={file.href}
                        download={file.fileName}
                        onClick={overview.watchForApp}
                      >
                        <Download />
                        <span>{`Get the ${PROGRAM_NAME} app`}</span>
                      </a>
                    </Button>
                    <ConnectionPlatformToggle
                      value={windows ? "windows" : "macos"}
                      onValueChange={(platform) =>
                        setCommandWindows(platform === "windows")
                      }
                      ariaLabel="System of the command"
                      size="default"
                      logosOnly
                      fill
                    />
                  </OneOf>
                  {/* One button that names the other way. Both names share
                      a box of the longer one's width, so the button is the
                      same size, in the same place, whichever it shows. */}
                  <Button variant="ghost" onClick={() => setCli(!cli)}>
                    {cli ? <Download /> : <SquareTerminal />}
                    <OneOf inline shown={cli ? 1 : 0}>
                      <span>CLI installation</span>
                      <span>Desktop app</span>
                    </OneOf>
                  </Button>
                </div>
                {cli ? (
                  // The prompt says it all: the line stays empty, and keeps
                  // its place.
                  <p aria-hidden className="mt-3 h-5" />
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
          </>
        )}
      </div>
      {apps.length > 0 && <AppMarks apps={apps} />}
    </section>
  );
}

/**
 * The CLI's prompt, where the card's headline is: one command, on one line,
 * that installs the app and signs it in to this deployment, which connects
 * the agents on the computer. A computer that has the app runs the same
 * command. The line scrolls sideways; Copy takes all of it.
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
    <section
      aria-label="CLI installation"
      className="flex h-9 items-center gap-2 rounded-md border bg-background pr-1 pl-3 font-mono text-sm"
    >
      <span aria-hidden className="text-muted-foreground select-none">
        $
      </span>
      <pre
        onCopy={onCopy}
        className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {command}
      </pre>
      <Button
        size="xs"
        variant="ghost"
        className="font-sans text-muted-foreground"
        onClick={async () => {
          if (await copy(command)) onCopy();
        }}
      >
        {copied ? <Check /> : <Copy />}
        <span>{copied ? "Copied" : "Copy"}</span>
      </Button>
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
    // As tall as the headline with its actions, so the two sides of the card
    // start and end on the same lines.
    <div className="flex min-h-32 flex-col justify-center rounded-2xl border bg-muted/40 px-5 py-4 lg:w-[22rem]">
      <ul aria-label="Agents the app connects" className="flex gap-2.5">
        {apps.slice(0, DRAWN_APPS).map((app) => (
          <li key={app.id}>
            <ClientIcon client={app} size={44} />
          </li>
        ))}
      </ul>
      <p className="mt-3 text-sm text-muted-foreground">
        and any agent you install later
      </p>
    </div>
  );
}
