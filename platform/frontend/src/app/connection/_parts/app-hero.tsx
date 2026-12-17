"use client";

// The hero of the Connect page, for a person whose app is not signed in yet:
// one action, the app. It offers the download, with the CLI's one command a
// switch away in the same card, under the same headline. Once the reader
// took the download, the same button connects the computer, and the line
// under it brings the download back. When the app opened the page for its
// sign-in, the card asks to approve it, in the same three lines.

import { Download, Info, LogIn, Settings, SquareTerminal } from "lucide-react";
import { useState } from "react";
import Link from "@/components/link";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { UnstyledButton } from "@/components/ui/unstyled-button";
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
  programDownload,
  programTargetOs,
} from "../connect-program.utils";
import { ConnectionPlatformToggle } from "../platform-select";
import { detectPlatform } from "../platform.utils";
import { HEADLINE, HeadlineSlot } from "./headline-slot";
import { openProgramLink, TEXT_LINK, WRAPPED_COMMAND } from "./program-link";
import {
  type ApprovedComputer,
  SignInApproval,
  useSignInRequestProblem,
} from "./sign-in-approval";
import type { ConnectOverview } from "./use-connect-overview";
import { useProgramTarget } from "./use-program-target";

/** The agents the hero draws: the first few the app connects. */
const DRAWN_APPS = 5;

export function AppHero({
  overview,
  appName,
  signInRequest,
  onApproved,
  bare = false,
}: {
  overview: ConnectOverview;
  appName: string;
  /** The app's sign-in request that the page was opened for, if any. */
  signInRequest: string | null;
  /** The person approved the request: the app signs in a moment later. */
  onApproved: (computer: ApprovedComputer) => void;
  /**
   * Inside another frame (the last row of the devices): only the actions,
   * with no card, no headline and no marks of the agents around them.
   */
  bare?: boolean;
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
  // The reader took the download: the next step is the app's sign-in.
  const [downloaded, setDownloaded] = useState(false);
  const target = useProgramTarget();
  // The system of the CLI's command: the download's, until the reader picks.
  const [commandWindows, setCommandWindows] = useState<boolean | null>(null);
  const windows = commandWindows ?? programTargetOs(target) === "windows";
  // What the page downloads for this system, where it offers the app.
  const file =
    manifest && appOffered
      ? programDownload({ target, appTargets: manifest.appTargets })
      : null;

  // The link that has the app on this computer sign in, where the served
  // app takes links.
  const signInLink =
    manifest && offersProgramLinks({ manifest, platform: detectPlatform() })
      ? connectComputerLink(window.location.origin)
      : null;
  const signIn = () => {
    if (!signInLink) return;
    openProgramLink(signInLink);
    overview.watchForApp();
  };
  // The button signs in once the download is taken and the app takes links.
  const toSignIn = downloaded && signInLink !== null;

  const headline = `Bring the agents on your computer into ${appName}`;

  // One structure in every state: a headline, a row of actions and a line
  // of text, with the tile beside them, held at the top. Each state fills
  // the three with its own, so the card keeps its shape and nothing moves.
  return (
    <section
      aria-label={`The ${PROGRAM_NAME} app`}
      className={cn(
        !bare &&
          "grid items-start gap-8 rounded-2xl border bg-card p-6 shadow-xs md:p-10 lg:grid-cols-[minmax(0,1fr)_auto]",
      )}
    >
      <div className="min-w-0">
        {approving ? (
          <SignInApproval
            requestId={signInRequest}
            headline={headline}
            onApproved={(computer) => {
              overview.watchForApp({ soon: true });
              onApproved(computer);
            }}
            onDenied={() => setDenied(true)}
          />
        ) : (
          <>
            {!bare && (
              <HeadlineSlot headline={headline}>
                <h2 className={HEADLINE}>{problem ?? headline}</h2>
              </HeadlineSlot>
            )}
            {file && manifest ? (
              <div className={cn(!bare && "mt-6")}>
                {/* One row in every mode: the download, the sign-in or
                    the command's system, then the switch. The first three
                    share one box, which each fills, so the switch stays
                    where it is, right beside them. */}
                <div className="flex min-h-9 flex-wrap items-center gap-2">
                  <OneOf shown={cli ? 2 : toSignIn ? 1 : 0}>
                    {/* The download for this computer's system. */}
                    <Button asChild className="w-full">
                      <a
                        href={file.href}
                        download={file.fileName}
                        onClick={() => {
                          overview.watchForApp();
                          setDownloaded(true);
                        }}
                      >
                        <Download />
                        <span>{`Get the ${PROGRAM_NAME} app`}</span>
                      </a>
                    </Button>
                    {/* The app is on the computer now: its link signs it
                        in and connects the computer. */}
                    <Button className="w-full" onClick={signIn}>
                      <LogIn />
                      <span>Connect this computer</span>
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
                  <CliPrompt windows={windows} onCopy={overview.watchForApp} />
                ) : toSignIn ? (
                  <p className="mt-3 text-sm text-muted-foreground">
                    <UnstyledButton
                      className={TEXT_LINK}
                      onClick={() => setDownloaded(false)}
                    >
                      Download the app again
                    </UnstyledButton>
                    <span>.</span>
                  </p>
                ) : (
                  <AlreadyHaveApp
                    signInLink={signInLink}
                    onSignIn={signIn}
                    onOpen={overview.watchForApp}
                  />
                )}
              </div>
            ) : (
              <InlineNotice
                variant="info"
                className={cn("max-w-2xl", !bare && "mt-6")}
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
      {apps.length > 0 && !bare && <AppMarks apps={apps} />}
    </section>
  );
}

/**
 * The CLI's prompt, in the card where the download's line was: one command
 * that installs the app and signs it in to this deployment, which connects
 * the agents on the computer. A computer that has the app runs the same
 * command.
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
 * agents it finds. Where the served app takes no links (`signInLink` is
 * null), the reader adds the deployment with its profile.
 */
function AlreadyHaveApp({
  signInLink,
  onSignIn,
  onOpen,
}: {
  signInLink: string | null;
  onSignIn: () => void;
  onOpen: () => void;
}) {
  return (
    <p className="mt-3 text-sm text-muted-foreground">
      <span>Already have the app? </span>
      {signInLink ? (
        <a
          href={signInLink}
          className={TEXT_LINK}
          onClick={(event) => {
            event.preventDefault();
            onSignIn();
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
