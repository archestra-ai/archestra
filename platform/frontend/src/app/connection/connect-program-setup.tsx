"use client";

// The Connect page's parts for an app that the `archestra` program sets up
// (design §9.6): the card of its own for the program's download, for a
// system the person picks, the download of the file that names this
// deployment (its profile), and the buttons and links that start the program
// with an `archestra://` link.

import { ChevronDown, Download } from "lucide-react";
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
import { ScriptBlock, SetupActionRow, useCopy } from "./connect-page-parts";
import {
  CONTEXT_FILE_DOWNLOAD_PATH,
  contextFileName,
  defaultProgramTarget,
  PROGRAM_FIRST_START_COMMAND,
  PROGRAM_NAME,
  PROGRAM_TARGETS,
  programDownloadPath,
  programFileName,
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
 * and, after a download from this page for macOS or Linux, the command that
 * starts the file.
 */
export function ProgramDownloadTile({
  appName,
  addLink,
  target,
  onTargetChange,
  clickRun,
  downloaded,
  onDownload,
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
  /**
   * The run of the Connect click while it waits: the download names it, so
   * the program's first start connects without a second click.
   */
  clickRun?: string;
  /** What this page downloaded, while its first start is still to come. */
  downloaded: ProgramTarget | null;
  /** The person downloaded with the card's button. */
  onDownload: (target: ProgramTarget) => void;
  dim?: boolean;
}) {
  const heading = `Download ${PROGRAM_NAME} desktop app`;
  return (
    <Band label={heading} dim={dim}>
      {/* The heading's line, as in the setup card: at its right end, the
          other way in. A person who has the program gets this deployment
          by a link where the program takes links, and by its profile
          anywhere. */}
      <div className="flex min-h-9 flex-wrap items-center justify-between gap-3">
        <StepHeading step={heading} mark={<Download strokeWidth={2.5} />} />
        <p className="text-xs text-muted-foreground">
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
      </div>
      {/* The box of the next cards: the text at the left, the action at the right. */}
      <div className="@container mt-2">
        <SetupActionRow wide>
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
            <Button asChild size="lg" className="h-12 flex-1 rounded-xl px-6">
              <a
                href={programDownloadPath(target, clickRun)}
                download={programFileName(target)}
                onClick={() => onDownload(target)}
              >
                <Download />
                {/* The space is for the name that a screen reader says. */}
                <span>Download for</span> <ProgramTargetName target={target} />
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
      {/* Windows opens the file from the browser's downloads, which the
          browser shows by itself. macOS and Linux open no downloaded
          program with a click: one line in a terminal starts the file. */}
      {downloaded && programTargetOs(downloaded) !== "windows" && (
        <FirstStart appName={appName} />
      )}
    </Band>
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
        <Button size="lg" className="h-12 rounded-xl px-3">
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
