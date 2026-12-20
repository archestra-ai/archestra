"use client";

import { Download, LogIn } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/kit/button";
import { CodeBlock } from "@/components/kit/copy-button";
import { Dialog } from "@/components/kit/dialog";
import { Notice } from "@/components/kit/notice";
import { Section } from "@/components/kit/section";
import { SegmentedControl } from "@/components/kit/segmented-control";
import { type SetupStep, SetupSteps } from "@/components/kit/setup-steps";
import { useAppName } from "@/lib/hooks/use-app-name";
import { loginCommand } from "@/lib/mcp/mcp-bridge-command";
import { useAppWays } from "../../../connection/_parts/use-app-ways";
import type { ConnectOverview } from "../../../connection/_parts/use-connect-overview";
import { ClientIcon } from "../../../connection/client-icon";
import type { ConnectClient } from "../../../connection/clients";
import {
  CONTEXT_FILE_DOWNLOAD_PATH,
  contextFileName,
  PROGRAM_NAME,
  programTargetOs,
} from "../../../connection/connect-program.utils";

/**
 * The golden path while the app has not signed in: get the app, then
 * connect this computer with it. The CLI's one command does both, a button
 * away. Where the deployment offers no app, a notice says so instead.
 */
export function ConnectSetup({ overview }: { overview: ConnectOverview }) {
  const { manifest, apps } = overview;
  const { target, file, connectLink, connect } = useAppWays(overview);
  const [cliOpen, setCliOpen] = useState(false);
  const [downloaded, markDownloaded] = useDownloadedThisSession();
  // Says why, not just what: the old page's headline.
  const title = `Bring the agents on your computer into ${useAppName()}`;

  if (!file || !manifest) {
    return (
      <Section title={title}>
        <Notice
          tone="info"
          title={`The ${PROGRAM_NAME} app is not available here yet`}
        >
          This deployment does not offer its download.
        </Notice>
      </Section>
    );
  }

  const steps: SetupStep[] = [
    {
      id: "app",
      icon: <Download aria-hidden />,
      title: `Get the ${PROGRAM_NAME} app`,
      description: <AgentMarks apps={apps} />,
      // Taken this session: the step is done and Connect becomes the next one.
      done: downloaded,
      action: (variant) => (
        <>
          <Button
            variant="ghost"
            onClick={() => {
              setCliOpen(true);
              overview.watchForApp();
            }}
          >
            Use the CLI
          </Button>
          <Button variant={variant} asChild>
            <a
              href={file.href}
              download={file.fileName}
              onClick={() => {
                markDownloaded();
                overview.watchForApp();
              }}
            >
              {`Get the ${PROGRAM_NAME} app`}
            </a>
          </Button>
        </>
      ),
    },
    connectLink
      ? {
          id: "connect",
          icon: <LogIn aria-hidden />,
          title: "Connect this computer",
          description: `Signs the app in to ${PROGRAM_NAME} with one approval in this browser.`,
          done: false,
          action: (variant) => (
            <Button variant={variant} asChild>
              <a
                href={connectLink}
                onClick={(event) => {
                  event.preventDefault();
                  connect();
                }}
              >
                Connect this computer
              </a>
            </Button>
          ),
        }
      : {
          id: "connect",
          icon: <LogIn aria-hidden />,
          title: "Add this deployment to the app",
          description: `Open its profile with the app to sign it in to ${PROGRAM_NAME}.`,
          done: false,
          action: (variant) => (
            <Button variant={variant} asChild>
              <a
                href={CONTEXT_FILE_DOWNLOAD_PATH}
                download={contextFileName()}
                onClick={() => overview.watchForApp()}
              >
                Download the profile
              </a>
            </Button>
          ),
        },
  ];

  return (
    <>
      <SetupSteps title={title} steps={steps} />
      <CliDialog
        open={cliOpen}
        onOpenChange={setCliOpen}
        defaultWindows={programTargetOs(target) === "windows"}
        onUse={() => {
          markDownloaded();
          overview.watchForApp();
        }}
      />
    </>
  );
}

/** The CLI's one command, in a dialog of its own. */
function CliDialog({
  open,
  onOpenChange,
  defaultWindows,
  onUse,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaultWindows: boolean;
  onUse: () => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Install with the CLI"
      description="One command installs the app and connects this computer."
      size="lg"
      footer={
        <Button type="button" onClick={() => onOpenChange(false)}>
          Done
        </Button>
      }
    >
      <CliCommand defaultWindows={defaultWindows} onUse={onUse} />
    </Dialog>
  );
}

/**
 * The CLI's one command: it installs the app and signs it in to this
 * deployment, which connects the agents on the computer. A computer that
 * has the app runs the same command.
 */
export function CliCommand({
  defaultWindows,
  onUse,
}: {
  defaultWindows: boolean;
  /** The reader is about to run it: watch for the app's sign-in. */
  onUse: () => void;
}) {
  const [system, setSystem] = useState<"unix" | "windows" | null>(null);
  const windows = system ? system === "windows" : defaultWindows;
  const command = loginCommand(window.location.origin, windows);
  return (
    <div className="flex flex-col gap-3">
      <SegmentedControl
        aria-label="System of the command"
        value={windows ? "windows" : "unix"}
        onValueChange={(value) => {
          setSystem(value);
          onUse();
        }}
        options={[
          { value: "unix", label: "macOS and Linux" },
          { value: "windows", label: "Windows" },
        ]}
      />
      {/* Copying it, or selecting it by hand, means it is about to run. */}
      <section aria-label="CLI installation" onCopy={onUse}>
        <CodeBlock code={command} label="command" />
      </section>
    </div>
  );
}

/** "Connects Claude Code, Cursor, Codex and any agent you install later." */
/**
 * The agents the app connects, as their logos, then "and any agent you
 * install later": what connecting brings, at a glance.
 */
function AgentMarks({ apps }: { apps: ConnectClient[] }) {
  const shown = apps.slice(0, SHOWN_APPS);
  if (shown.length === 0) {
    return (
      <span>
        Connects the agents on your computer, and any you install later
      </span>
    );
  }
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1.5">
      <ul
        aria-label="Agents the app connects"
        className="flex items-center gap-1"
      >
        {shown.map((app) => (
          <li key={app.id} title={app.label}>
            <ClientIcon client={app} size={20} />
          </li>
        ))}
      </ul>
      <span className="sr-only">
        {shown.map((app) => app.label).join(", ")}
      </span>
      <span>and any agent you install later</span>
    </span>
  );
}

const SHOWN_APPS = 5;

/**
 * Whether the app was downloaded (or its CLI command used) in this browser
 * tab, so the step stays done across a reload until the app signs in.
 */
function useDownloadedThisSession(): [boolean, () => void] {
  const [downloaded, setDownloaded] = useState(
    () => readSession(DOWNLOADED_KEY) === "1",
  );
  return [
    downloaded,
    () => {
      writeSession(DOWNLOADED_KEY, "1");
      setDownloaded(true);
    },
  ];
}

const DOWNLOADED_KEY = "archestra:connect:app-downloaded";

function readSession(key: string): string | null {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeSession(key: string, value: string) {
  try {
    window.sessionStorage.setItem(key, value);
  } catch {
    // Storage off: the step is done until the page reloads.
  }
}
