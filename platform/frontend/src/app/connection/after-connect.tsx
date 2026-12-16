"use client";

// What comes after the connect prompt: cards under the connect band. Copying
// the prompt starts a status card waiting; a "connected" broadcast from the
// approval tab (or "Done?") turns it into the welcome prompt. The one
// button's connect shows its run's status instead, until it is connected. Claude Desktop
// has no approval tab: its download (or copied command) shows the welcome
// prompt at once. A second card offers the subscription a person already pays
// the agent's vendor for, when the agent has one of its own: it opens by
// itself once the agent is connected. Each card opens and closes on its own,
// from a "Show …" link that stays right under the band.

import { Check, Loader2, X } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils/tailwind";
import {
  AfterConnectSubscriptions,
  ShowSubscriptionsLink,
  useOwnSubscription,
} from "./_parts/after-connect-subscriptions";
import type { ConnectClient } from "./clients";
import {
  AfterCard,
  nameOf,
  PromptRow,
  Stem,
  sentenceNameOf,
  TextButton,
  useCopy,
} from "./connect-page-parts";
import type { RunPart } from "./connect-run.utils";

export type AfterConnectPhase =
  | "idle"
  | "waiting"
  | "run"
  | "finish"
  | "connected"
  | "starter";

/** The card's state, and the setup it was entered from. */
export interface AfterConnectRun {
  phase: AfterConnectPhase;
  /** The setup (agent, mode, choices) the phase belongs to. */
  key: string;
  /** The agent the prompt was copied for. */
  client: ConnectClient;
  /** The installer command was copied, not the prompt. */
  script: boolean;
  /** The command copied was the `archestra` program's. */
  program: boolean;
  /** The gateway's server name in that agent, when the setup sets it. */
  serverName: string | null;
  /** The one button's connect, which its run's status followed. */
  fromRun?: boolean;
  /** The parts of the setup, as the program reported them for the run. */
  parts?: RunPart[];
  /** The program reported the sign-in to the MCP gateway as done. */
  signedIn?: boolean;
}

export function AfterConnect({
  phase,
  client,
  script,
  connector = null,
  welcome,
  showLink,
  onPhase,
  offer,
  onOffer,
  connectedText,
  runCard,
  connectedParts,
}: {
  phase: AfterConnectPhase;
  client: ConnectClient;
  script: boolean;
  /** What the connected card says, when the page knows better than below. */
  connectedText?: string;
  /** The status of the one button's connect, while it runs. */
  runCard?: (onClose: () => void) => ReactNode;
  /** The parts of the setup, on the connected card. */
  connectedParts?: ReactNode;
  /** The gateway's connector in Claude Desktop; null without tools. */
  connector?: string | null;
  /** The welcome prompt; null until the page knows its origin. */
  welcome: string | null;
  /** Offer "Show the starter prompt" while idle. */
  showLink: boolean;
  onPhase: (phase: AfterConnectPhase) => void;
  /** The subscription card of the selected agent, and whether it is open. */
  offer: { client: ConnectClient; open: boolean };
  onOffer: (open: boolean) => void;
}) {
  const name = nameOf(client);
  const id = useId();
  const ids = {
    prompt: `${id}-prompt`,
    promptLink: `${id}-prompt-link`,
    offer: `${id}-offer`,
    offerLink: `${id}-offer-link`,
  };
  // A card and the link that shows it again replace each other: after
  // either one, the keyboard goes to what took its place.
  const focusNext = useRef<string | null>(null);
  useEffect(() => {
    const target = focusNext.current;
    if (!target) return;
    focusNext.current = null;
    document.getElementById(target)?.focus();
  });
  const closePrompt = () => {
    focusNext.current = ids.promptLink;
    onPhase("idle");
  };
  // The installer ends with a command that starts every script agent but
  // Cursor, which has no command to start.
  const launches = script && client.id !== "cursor" && client.id !== "chatgpt";
  // Agents without a subscription of their own get no card and no link.
  const ownSubscription = useOwnSubscription(offer.client).own !== null;
  const promptOpen = phase !== "idle";
  const offerOpen = offer.open && ownSubscription;
  const promptLink = phase === "idle" && showLink;
  const offerLink = !offer.open && ownSubscription;

  return (
    <>
      {/* Right under the band, whatever is open: a link for each closed
          card, beside the line down to the first open one. */}
      {(promptOpen || offerOpen || promptLink || offerLink) && (
        <div className="grid min-h-8 grid-cols-[1fr_1px_1fr]">
          <div
            aria-hidden
            className={cn(
              "col-start-2",
              (promptOpen || offerOpen) && "bg-foreground/60",
            )}
          />
          <div className="col-start-3 flex flex-wrap content-start justify-end gap-x-4 gap-y-1 pt-2 pr-1.5 text-xs text-muted-foreground">
            {promptLink && (
              <TextButton
                id={ids.promptLink}
                onClick={() => {
                  focusNext.current = ids.prompt;
                  onPhase("starter");
                }}
              >
                Show the starter prompt
              </TextButton>
            )}
            {offerLink && (
              <ShowSubscriptionsLink
                id={ids.offerLink}
                client={offer.client}
                onClick={() => {
                  focusNext.current = ids.offer;
                  onOffer(true);
                }}
              />
            )}
          </div>
        </div>
      )}

      {/* Announces the status as it moves on, not the other cards. */}
      <div aria-live="polite">
        {phase === "waiting" && (
          <section
            aria-label="Connection status"
            className="flex flex-wrap items-center gap-3 rounded-2xl border bg-card px-[18px] py-3.5 shadow-sm"
          >
            <Loader2
              aria-hidden
              className="size-4 shrink-0 text-muted-foreground motion-safe:animate-spin"
            />
            <p className="text-sm font-semibold">Waiting for approval</p>
            <p className="min-w-0 flex-1 basis-64 text-xs text-muted-foreground">
              {script ? "The command" : sentenceNameOf(client)} opens a browser
              page. Approve there and this card moves on by itself.
            </p>
            <span className="text-xs text-muted-foreground">
              <TextButton onClick={() => onPhase("connected")}>
                Done? Show the next step
              </TextButton>
            </span>
            <Button variant="outline" size="xs" onClick={closePrompt}>
              <X />
              Cancel
            </Button>
          </section>
        )}

        {phase === "finish" && (
          <AfterCard
            label="Next steps"
            titleId={ids.prompt}
            title={`Next, ask ${name} what it can do now`}
            onClose={closePrompt}
            text={
              connector
                ? `Once ${connector} is connected and turned on in Desktop, paste this into a new conversation.`
                : "Once Desktop restarts, paste this into a new conversation."
            }
          >
            <WelcomePrompt text={welcome} />
          </AfterCard>
        )}

        {phase === "connected" && (
          <AfterCard
            label="Connection status"
            success
            badge={
              <span
                aria-hidden
                className="grid size-6 shrink-0 place-items-center rounded-full bg-emerald-600 text-white [&_svg]:size-3.5"
              >
                <Check strokeWidth={2.5} />
              </span>
            }
            titleId={ids.prompt}
            title={`Connected. Next, ask ${name} what it can do now`}
            onClose={closePrompt}
            text={
              connectedText !== undefined
                ? connectedText
                : launches
                  ? `Your terminal ends with a command that starts ${name} and asks it what it can do. You can also paste this into a new ${name} session.`
                  : client.id === "chatgpt" && script
                    ? "Once the terminal says setup is done, restart ChatGPT and paste this into a new local Work or Codex conversation."
                    : `Once ${script ? "your terminal" : name} says setup is done, paste this into a new ${name} session.`
            }
          >
            {connectedParts}
            <WelcomePrompt text={welcome} />
          </AfterCard>
        )}

        {phase === "run" && runCard?.(closePrompt)}
      </div>

      {phase === "starter" && (
        <AfterCard
          label="Starter prompt"
          titleId={ids.prompt}
          title="Starter prompt"
          onClose={closePrompt}
          text={`Works once ${name} is connected. If it isn't yet, it points you back to the Connect page.`}
        >
          <WelcomePrompt text={welcome} />
        </AfterCard>
      )}

      {/* Outside the live region: a card of choices, not a status to read
          out. Under the prompt card when both are open, as their links. */}
      {offerOpen && (
        <>
          {promptOpen && <Stem />}
          <AfterConnectSubscriptions
            client={offer.client}
            titleId={ids.offer}
            onClose={() => {
              focusNext.current = ids.offerLink;
              onOffer(false);
            }}
          />
        </>
      )}
    </>
  );
}

function WelcomePrompt({ text }: { text: string | null }) {
  const { copied, copy } = useCopy();
  return (
    <PromptRow
      text={text}
      copied={copied}
      onCopy={() => text && void copy(text)}
    />
  );
}
