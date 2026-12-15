"use client";

// The approval of a request that the `archestra` program makes: one row for
// each app it names, built from the Connect page's own setup panel, and one
// Approve for them all. The approval page that the program opens shows it.

import { TriangleAlert } from "lucide-react";
import { type ReactNode, useCallback, useId, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { useClientConnection } from "@/lib/client-connection.query";
import dynamic from "@/lib/dynamic";
import { useAppName } from "@/lib/hooks/use-app-name";
import {
  type ApprovalRow,
  ClientConnectionApproval,
} from "./client-connection-approval";
import { ClientIcon } from "./client-icon";
import { CONNECT_CLIENTS } from "./clients";
import type {
  ConnectCommandPanel,
  ConnectRowGives,
  ConnectRowSetupState,
} from "./connect-command-panel";
import { DetailsFold } from "./details-fold";
import {
  programChanges,
  type RequestedApp,
  rowStatus,
  shownRequestApps,
} from "./program-request.utils";

// The setup panel is large; it loads once a request arrives.
const SetupPanel = dynamic(() =>
  import("./connect-command-panel").then((m) => m.ConnectCommandPanel),
);

/** A row's choices, as the setup panel takes them. */
type ProgramRowPanel = Omit<
  Parameters<typeof ConnectCommandPanel>[0],
  "variant" | "requestPlatform" | "onSetupState" | "refreshToken"
>;

/** How the page sets up one app of the request. */
type ProgramRowSpec =
  | {
      panel: ProgramRowPanel;
      /**
       * Where the row's choices start is still loading: its setup waits, so
       * it is made once, from the right choices.
       */
      waiting?: boolean;
      /** Under the app's name: where its choices start. */
      startsFrom?: string | null;
    }
  | {
      panel: null;
      /** Why this page cannot set the app up, and what to do instead. */
      unavailable: string;
    };

const NOTHING_GIVEN: ConnectRowGives = {
  gateway: null,
  mcpServerName: "",
  proxySelected: false,
  skillsSelected: false,
};

export function ProgramRequestApproval({
  requestId,
  rowFor,
}: {
  requestId: string;
  /** How the page sets up each app of the request. */
  rowFor: (app: RequestedApp) => ProgramRowSpec;
}) {
  const request = useClientConnection(requestId);
  const appName = useAppName();
  const apps = shownRequestApps(request.data?.clients ?? []);
  const [states, setStates] = useState<
    Partial<Record<string, ConnectRowSetupState>>
  >({});
  // A refused approval (a setup expired, say) makes every setup again.
  const [refreshToken, setRefreshToken] = useState(0);
  // A report that changes nothing keeps the rows as they are.
  const onRowState = useCallback(
    (clientId: string, state: ConnectRowSetupState) =>
      setStates((current) =>
        sameRowState(current[clientId], state)
          ? current
          : { ...current, [clientId]: state },
      ),
    [],
  );
  const rows = apps.map((app) => {
    const spec = rowFor(app);
    const state = states[app.clientId];
    const row: ApprovalRow = spec.panel
      ? {
          clientId: app.clientId,
          setupId: state?.setupId ?? null,
          problem: state?.problem ?? null,
          ...(state?.gives ?? NOTHING_GIVEN),
        }
      : {
          clientId: app.clientId,
          setupId: null,
          problem: spec.unavailable,
          ...NOTHING_GIVEN,
        };
    return { app, spec, row };
  });
  const platform = request.data?.platform ?? "macos";
  const deviceName = request.data?.deviceName ?? null;
  return (
    <ClientConnectionApproval
      requestId={requestId}
      rows={rows.map(({ row }) => row)}
      onApproveRefused={() => setRefreshToken((n) => n + 1)}
      details={
        <div className="space-y-4 pt-1">
          {request.data && apps.length === 0 && (
            <InlineNotice variant="neutral">
              <InlineNoticeText>
                Every app in this request is already connected.
              </InlineNoticeText>
            </InlineNotice>
          )}
          {rows.map(({ app, spec }) => (
            <ProgramRow
              key={app.clientId}
              app={app}
              status={rowStatus(app, appName)}
              changes={programChanges({
                clientId: app.clientId,
                label: labelOf(app.clientId),
                platform,
                deviceName,
              })}
            >
              {spec.panel ? (
                <>
                  {spec.startsFrom && (
                    <p className="text-xs text-muted-foreground">
                      {spec.startsFrom}
                    </p>
                  )}
                  {!spec.waiting && (
                    <RowPanel
                      clientId={app.clientId}
                      panel={spec.panel}
                      platform={platform}
                      onRowState={onRowState}
                      refreshToken={refreshToken}
                    />
                  )}
                </>
              ) : (
                <InlineNotice variant="error" role="alert">
                  <TriangleAlert aria-hidden />
                  <InlineNoticeText>{spec.unavailable}</InlineNoticeText>
                </InlineNotice>
              )}
            </ProgramRow>
          ))}
        </div>
      }
    />
  );
}

/** A row's setup panel, which reports its setup under the row's app. */
function RowPanel({
  clientId,
  panel,
  platform,
  onRowState,
  refreshToken,
}: {
  clientId: string;
  panel: ProgramRowPanel;
  platform: "macos" | "linux" | "windows";
  onRowState: (clientId: string, state: ConnectRowSetupState) => void;
  refreshToken: number;
}) {
  const onSetupState = useCallback(
    (state: ConnectRowSetupState) => onRowState(clientId, state),
    [onRowState, clientId],
  );
  return (
    <SetupPanel
      {...panel}
      variant="row"
      requestPlatform={platform}
      onSetupState={onSetupState}
      refreshToken={refreshToken}
    />
  );
}

function sameRowState(
  a: ConnectRowSetupState | undefined,
  b: ConnectRowSetupState,
): boolean {
  return (
    a !== undefined &&
    a.setupId === b.setupId &&
    a.problem === b.problem &&
    a.gives?.gateway?.id === b.gives?.gateway?.id &&
    a.gives?.gateway?.name === b.gives?.gateway?.name &&
    a.gives?.mcpServerName === b.gives?.mcpServerName &&
    a.gives?.proxySelected === b.gives?.proxySelected &&
    a.gives?.skillsSelected === b.gives?.skillsSelected
  );
}

/** One app of the request: its name and status, its setup, and its details. */
function ProgramRow({
  app,
  status,
  changes,
  children,
}: {
  app: RequestedApp;
  status: string;
  changes: ReturnType<typeof programChanges>;
  children: ReactNode;
}) {
  const headingId = useId();
  const client = CONNECT_CLIENTS.find((c) => c.id === app.clientId);
  return (
    <section aria-labelledby={headingId} className="space-y-2.5 border-t pt-4">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        {client && <ClientIcon client={client} size={22} />}
        <h3 id={headingId} className="text-sm font-semibold">
          {labelOf(app.clientId)}
        </h3>
        <Badge
          variant={app.mode === "update" ? "secondary" : "outline"}
          className="ml-auto font-normal text-muted-foreground"
        >
          {status}
        </Badge>
      </div>
      {children}
      <DetailsFold>
        <p>{changes.lead}</p>
        {changes.items.length > 0 && (
          <ul className="list-disc space-y-0.5 pl-4">
            {changes.items.map((item) => (
              <li key={item.text}>
                {item.path ? (
                  <code className="font-mono text-[11px] text-foreground">
                    {item.text}
                  </code>
                ) : (
                  <span>{item.text}</span>
                )}
              </li>
            ))}
          </ul>
        )}
        {changes.note && <p>{changes.note}</p>}
      </DetailsFold>
    </section>
  );
}

function labelOf(clientId: string): string {
  return CONNECT_CLIENTS.find((c) => c.id === clientId)?.label ?? clientId;
}
