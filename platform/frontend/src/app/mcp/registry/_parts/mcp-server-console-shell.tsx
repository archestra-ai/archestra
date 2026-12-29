"use client";

import type {
  McpExecClosedMessage,
  McpExecErrorMessage,
  McpExecOutputMessage,
  McpExecStartedMessage,
  McpExecWakingMessage,
} from "@archestra/shared";
import { RefreshCw } from "lucide-react";
import { type SyntheticEvent, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import styles from "@/components/exec/exec-terminal.module.css";
import {
  disposeTerminal,
  isUsableTerminalDimensions,
} from "@/components/exec/exec-terminal.utils";
import { Button } from "@/components/ui/button";
import { copyToClipboard } from "@/lib/clipboard";
import { useOrchestrator } from "@/lib/mcp/use-orchestrator";
import { cn } from "@/lib/utils/tailwind";
import websocketService from "@/lib/websocket/websocket";
import { ConsoleState, Pulse, StatusItem } from "./mcp-server-console-ui";

export type Shell = ReturnType<typeof useShellSession>;

/**
 * The same xterm lifecycle as ExecTerminal, with its chrome lifted out so the
 * console frame owns the toggle, status and command. Transport = McpExecTerminal.
 */
export function useShellSession(serverId: string | null, isActive: boolean) {
  const terminalRef = useRef<HTMLDivElement>(null);
  const terminalInstanceRef = useRef<import("@xterm/xterm").Terminal | null>(
    null,
  );
  const [status, setStatus] = useState<ShellConnection>("idle");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [closedReason, setClosedReason] = useState<string | null>(null);
  const [command, setCommand] = useState<string | null>(null);
  const [focusTerminal, setFocusTerminalState] = useState(true);
  const focusTerminalRef = useRef(true);
  // Bumped by "Try again" to open a fresh session after an error.
  const [attempt, setAttempt] = useState(0);

  const setFocusTerminal = (focused: boolean) => {
    focusTerminalRef.current = focused;
    setFocusTerminalState(focused);
    const terminal = terminalInstanceRef.current;
    if (!terminal) return;
    terminal.options.disableStdin = !focused;
    terminal.clearSelection();
    terminal.blur();
    if (terminal.textarea) terminal.textarea.disabled = !focused;
  };

  useEffect(() => {
    // A different connection's command/error must never linger.
    setCommand(null);
    setErrorMessage(null);
    setClosedReason(null);
    if (!serverId || !isActive || !terminalRef.current) return;
    let disposed = false;
    let teardown: (() => void) | undefined;
    let startTimer: ReturnType<typeof setTimeout> | undefined;

    const init = async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
      ]);
      await import("@xterm/xterm/css/xterm.css");
      if (disposed || !terminalRef.current) return;

      const fitAddon = new FitAddon();
      const terminal = new Terminal({
        cursorBlink: true,
        fontSize: 12,
        lineHeight: 1.25,
        fontFamily:
          "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace",
        // Same surface as the console frame (slate-950) so the grid has no
        // second, blacker rectangle inside the panel.
        theme: {
          background: "#020617",
          foreground: "#e2e8f0",
          cursor: "#e2e8f0",
          selectionBackground: "#334155",
        },
        scrollback: 5000,
        scrollSensitivity: 3,
        disableStdin: !focusTerminalRef.current,
      });
      terminal.loadAddon(fitAddon);
      terminal.open(terminalRef.current);
      if (terminal.textarea) {
        terminal.textarea.disabled = !focusTerminalRef.current;
      }
      terminal.attachCustomKeyEventHandler((event) => {
        if (!focusTerminalRef.current) return false;
        if (
          event.type === "keydown" &&
          (event.metaKey || event.ctrlKey) &&
          !event.altKey &&
          event.key.toLowerCase() === "c" &&
          terminal.hasSelection()
        ) {
          event.preventDefault();
          void copyToClipboard(terminal.getSelection()).catch(() =>
            toast.error("Could not copy terminal text to clipboard"),
          );
          return false;
        }
        return true;
      });
      terminal.onResize(({ cols, rows }) => {
        if (!disposed && isUsableTerminalDimensions({ cols, rows })) {
          websocketService.send({
            type: "mcp_exec_resize",
            payload: { serverId, cols, rows },
          });
        }
      });
      terminalInstanceRef.current = terminal;

      let closeSession: (() => void) | undefined;
      let layoutReady = false;

      const openSession = () => {
        if (disposed || closeSession) return;
        const dims = fitAddon.proposeDimensions();
        if (!layoutReady || !isUsableTerminalDimensions(dims)) return;
        try {
          fitAddon.fit();
        } catch {
          return;
        }
        setStatus("connecting");
        setErrorMessage(null);
        let ended = false;
        websocketService.connect();
        const armStartTimer = ({
          pending,
          ms,
          message,
        }: {
          pending: ShellConnection;
          ms: number;
          message: string;
        }) => {
          clearTimeout(startTimer);
          startTimer = setTimeout(() => {
            if (disposed) return;
            setStatus((st) => {
              if (st !== pending) return st;
              setErrorMessage(message);
              return "error";
            });
          }, ms);
        };
        armStartTimer({
          pending: "connecting",
          ms: 15000,
          message: "The server didn't accept the session within 15 seconds.",
        });
        const unsubs = [
          // A hibernated server is waking: the backend answers again once the
          // pod is ready (or the wake failed), well within this allowance.
          websocketService.subscribe(
            "mcp_exec_waking",
            (m: McpExecWakingMessage) => {
              if (disposed || m.payload.serverId !== serverId) return;
              setStatus("waking");
              armStartTimer({
                pending: "waking",
                ms: WAKE_TIMEOUT_MS,
                message: "The server didn't wake up in time. Try again.",
              });
            },
          ),
          websocketService.subscribe(
            "mcp_exec_started",
            (m: McpExecStartedMessage) => {
              if (disposed || m.payload.serverId !== serverId) return;
              clearTimeout(startTimer);
              setStatus("connected");
              setCommand(m.payload.command);
              const d = fitAddon.proposeDimensions();
              if (isUsableTerminalDimensions(d)) {
                websocketService.send({
                  type: "mcp_exec_resize",
                  payload: { serverId, cols: d.cols, rows: d.rows },
                });
              }
            },
          ),
          websocketService.subscribe(
            "mcp_exec_output",
            (m: McpExecOutputMessage) => {
              if (disposed || m.payload.serverId !== serverId) return;
              terminal.write(m.payload.data);
            },
          ),
          websocketService.subscribe(
            "mcp_exec_error",
            (m: McpExecErrorMessage) => {
              if (disposed || m.payload.serverId !== serverId) return;
              ended = true;
              clearTimeout(startTimer);
              setStatus("error");
              setErrorMessage(m.payload.error);
            },
          ),
          websocketService.subscribe(
            "mcp_exec_closed",
            (m: McpExecClosedMessage) => {
              if (disposed || m.payload.serverId !== serverId) return;
              ended = true;
              clearTimeout(startTimer);
              setClosedReason(m.payload.reason ?? null);
              setStatus("disconnected");
            },
          ),
        ];
        const subscribe = () =>
          websocketService.send({
            type: "subscribe_mcp_exec",
            payload: { serverId },
          });
        // A reconnect drops server-side subscriptions; re-open a live session.
        // One that ended (an error, a closed shell) stays ended until Try
        // again, so a reconnect never re-wakes a server nobody asked for.
        const offConn = websocketService.onConnectionChange((c) => {
          if (c && !ended) subscribe();
        });
        // Not connected yet: the connection's open re-subscribes above, so
        // sending here as well would queue a second request.
        if (websocketService.isConnected()) subscribe();
        closeSession = () => {
          offConn();
          for (const u of unsubs) u();
          websocketService.send({
            type: "unsubscribe_mcp_exec",
            payload: { serverId },
          });
        };
      };

      terminal.onData((data) => {
        if (disposed || !focusTerminalRef.current) return;
        websocketService.send({
          type: "mcp_exec_input",
          payload: { serverId, data },
        });
      });

      const ro = new ResizeObserver(() => {
        if (disposed) return;
        if (!isUsableTerminalDimensions(fitAddon.proposeDimensions())) return;
        try {
          fitAddon.fit();
        } catch {
          // ignore transitional fit errors
        }
        openSession();
      });
      ro.observe(terminalRef.current);
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          layoutReady = true;
          openSession();
        }),
      );

      teardown = () => {
        ro.disconnect();
        closeSession?.();
      };
    };

    void init();
    return () => {
      disposed = true;
      clearTimeout(startTimer);
      teardown?.();
      if (terminalInstanceRef.current)
        disposeTerminal(terminalInstanceRef.current);
      terminalInstanceRef.current = null;
      setStatus("idle");
    };
  }, [serverId, isActive, attempt]);

  return {
    terminalRef,
    status,
    errorMessage,
    closedReason,
    command,
    focusTerminal,
    setFocusTerminal,
    focusTerminalRef,
    retry: () => setAttempt((n) => n + 1),
  };
}

export function ShellStatus({
  shell,
  active,
}: {
  shell: Shell;
  active: boolean;
}) {
  const { workload } = useOrchestrator();
  if (!active) {
    return (
      <StatusItem>
        <Pulse tone="off" />
        <span>Unavailable</span>
      </StatusItem>
    );
  }
  return (
    <>
      <StatusItem>
        {shell.status === "connected" ? (
          <>
            <Pulse tone="live" />
            <span className="text-emerald-400">Connected</span>
          </>
        ) : shell.status === "error" ? (
          <>
            <Pulse tone="err" />
            <span className="text-red-400">Error</span>
          </>
        ) : shell.status === "disconnected" ? (
          <>
            <Pulse tone="off" />
            <span>Session ended</span>
          </>
        ) : shell.status === "waking" ? (
          <>
            <Pulse tone="warn" />
            <span>Waking server</span>
          </>
        ) : (
          <>
            <Pulse tone="warn" />
            <span>Connecting</span>
          </>
        )}
      </StatusItem>
      {shell.status === "connected" && (
        <StatusItem hideBelow="sm">
          <span className="text-slate-500">
            {shell.focusTerminal ? `input → ${workload}` : "selecting text"}
          </span>
        </StatusItem>
      )}
    </>
  );
}

export function ShellBody({ shell }: { shell: Shell }) {
  const { workload } = useOrchestrator();
  const stop = (event: SyntheticEvent) => {
    if (!shell.focusTerminalRef.current) event.stopPropagation();
  };
  const hidden =
    shell.status === "connecting" ||
    shell.status === "waking" ||
    shell.status === "error" ||
    shell.status === "disconnected";
  return (
    <>
      {shell.status === "connecting" && (
        <ConsoleState
          tone="loading"
          title={`Opening a shell in the ${workload}`}
          detail="Attaching /bin/sh inside the mcp-server container."
        />
      )}
      {shell.status === "waking" && (
        <ConsoleState
          tone="loading"
          title="Waking the server"
          detail="It scaled down while idle. The shell opens on its own once the pod is running."
        />
      )}
      {shell.status === "error" && (
        <ConsoleState
          tone="error"
          title="Unable to open the terminal"
          detail={shell.errorMessage || "The terminal connection failed."}
          action={
            <Button
              variant="outline"
              size="xs"
              onClick={shell.retry}
              className="border-slate-700 bg-slate-900 text-slate-200 hover:bg-slate-800 hover:text-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:hover:bg-slate-800"
            >
              <RefreshCw className="size-3" />
              <span>Try again</span>
            </Button>
          }
        />
      )}
      {shell.status === "disconnected" && (
        <ConsoleState
          tone="warning"
          title="Session terminated"
          detail={shell.closedReason}
        />
      )}
      <div className={cn("min-h-0 flex-1 py-2 pr-1 pl-3", hidden && "hidden")}>
        {/* oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- xterm owns the interactive textarea; this wrapper gates its events. */}
        <div
          ref={shell.terminalRef}
          className={cn("h-full", !shell.focusTerminal && styles.browserMode)}
          onMouseDownCapture={stop}
          onMouseUpCapture={stop}
          onMouseMoveCapture={stop}
          onClickCapture={stop}
          onDoubleClickCapture={stop}
          onWheelCapture={stop}
          onCopyCapture={stop}
          onPasteCapture={stop}
          onKeyDownCapture={stop}
          onKeyUpCapture={stop}
          onKeyDown={(e) => {
            if (shell.focusTerminalRef.current) e.stopPropagation();
          }}
          onKeyUp={(e) => {
            if (shell.focusTerminalRef.current) e.stopPropagation();
          }}
          onContextMenuCapture={(e) => {
            stop(e);
            if (shell.focusTerminalRef.current) e.preventDefault();
          }}
        />
      </div>
    </>
  );
}

// A wake scales the pod up and waits for it to be ready. The backend gives up
// after 90 seconds, so this only covers a reply that never arrives.
const WAKE_TIMEOUT_MS = 120_000;

type ShellConnection =
  | "idle"
  | "connecting"
  | "waking"
  | "connected"
  | "disconnected"
  | "error";
