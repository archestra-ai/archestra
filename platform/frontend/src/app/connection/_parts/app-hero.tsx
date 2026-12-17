"use client";

// The hero of the Connect page: one action, the app. Before the app signs in
// it offers the download; after, it says the app is connected and offers the
// download for another computer.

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
import { ClientIcon } from "../client-icon";
import type { ConnectClient } from "../clients";
import { PROGRAM_NAME } from "../connect-program.utils";
import { appDownloadOf, GetAppDialog } from "./get-app-dialog";
import { PlatformSelect } from "./platform-select";
import type { ConnectOverview } from "./use-connect-overview";
import { useProgramTarget } from "./use-program-target";

/** The agents the hero names and draws: the first few the app connects. */
const NAMED_APPS = 3;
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
  // The steps install with the CLI in place of the download.
  const [terminal, setTerminal] = useState(false);
  const [target, setTarget, processorKnown] = useProgramTarget();
  // The sign-in the reader waited for arrived: the page shows it.
  useEffect(() => {
    if (appSignedIn) setOpen(false);
  }, [appSignedIn]);
  const openSteps = (withTerminal: boolean) => {
    setTerminal(withTerminal);
    setOpen(true);
  };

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
      terminal={terminal}
      onTerminalChange={setTerminal}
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
          <Button variant="outline" size="sm" onClick={() => openSteps(false)}>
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
      className="grid items-center gap-8 rounded-2xl border bg-card p-6 shadow-xs md:p-10 lg:grid-cols-[minmax(0,1fr)_auto]"
    >
      <div className="min-w-0">
        <p className="text-sm font-medium text-primary">One app, every agent</p>
        <h2
          id="connect-hero-title"
          className="mt-4 text-2xl font-semibold tracking-tight text-balance md:text-3xl"
        >
          {`Bring the agents on your computer into ${appName}`}
        </h2>
        <p className="mt-4 max-w-2xl text-base leading-relaxed text-foreground/80">
          {`Install the ${PROGRAM_NAME} app once. It connects ${namesOf(apps)} by itself, and keeps them up to date with your organization's MCP servers, skills and guardrails.`}
        </p>
        {file ? (
          // The download for the system beside it, which opens the steps;
          // the same steps with the CLI's install in place of the download.
          <div className="mt-6 flex flex-wrap items-center gap-2">
            <Button asChild>
              <a
                href={file.href}
                download={file.fileName}
                onClick={() => {
                  openSteps(false);
                  overview.watchForApp();
                }}
              >
                <Download />
                <span>{`Get the ${PROGRAM_NAME} app`}</span>
              </a>
            </Button>
            <PlatformSelect target={target} onTargetChange={setTarget} />
            <Button variant="ghost" onClick={() => openSteps(true)}>
              <SquareTerminal />
              Install with the CLI
            </Button>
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
      {apps.length > 0 && <AppMarks apps={apps} />}
      {dialog}
    </section>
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

/**
 * The agents the app connects, in a sentence: all of them while they are
 * few ("Claude Code and Codex CLI"), else the first ones and a word for the
 * rest ("Claude Code, Cursor, Codex CLI and your other agents").
 */
function namesOf(apps: ConnectClient[]): string {
  const labels = apps.map((app) => app.label);
  if (labels.length === 0) return "your agents";
  if (labels.length === 1) return labels[0];
  if (labels.length <= NAMED_APPS)
    return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
  return `${labels.slice(0, NAMED_APPS).join(", ")} and your other agents`;
}
