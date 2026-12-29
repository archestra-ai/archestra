"use client";

import { archestraApiSdk } from "@archestra/shared";
import { useEffect, useState } from "react";
import { Button } from "@/components/kit/button";
import { CardRow, RowCard } from "@/components/kit/row-card";
import { ROW_ACTION_CLASS } from "@/components/kit/row-list";
import { Section } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import { Switch } from "@/components/kit/switch";
import { TokenManagerDialog } from "@/components/teams/token-manager-dialog";
import { useSession } from "@/lib/auth/auth.query";
import {
  useEnterpriseFeature,
  usePublicConfig,
} from "@/lib/config/config.query";
import { useSearchParams } from "@/lib/navigation";
import { useOrganization } from "@/lib/organization.query";
import { useRotateUserToken, useUserToken } from "@/lib/user-token.query";
import {
  ChangePasswordDialog,
  DisableTwoFactorDialog,
  EnableTwoFactorDialog,
} from "./security-dialogs";

/**
 * How you sign in, and the token your MCP and A2A clients present as you.
 * Password shows only where the deployment uses passwords at all: with basic
 * auth off, sign-in belongs to the identity provider.
 */
export function SecuritySection() {
  const { data: publicConfig, isLoading } = usePublicConfig();
  const showPassword = !isLoading && !(publicConfig?.disableBasicAuth ?? false);
  const [changingPassword, setChangingPassword] = useState(false);
  const highlight = useSearchParams().get("highlight");

  // `?highlight=change-password` is where the default-credentials warning
  // sends an admin still on the seeded password.
  useEffect(() => {
    if (highlight === "change-password" && showPassword) {
      setChangingPassword(true);
    }
  }, [highlight, showPassword]);

  return (
    <Section title="Sign-in and security">
      <RowCard>
        {showPassword && (
          <CardRow
            label="Password"
            value={
              <>
                <span aria-hidden className="tracking-widest">
                  ••••••••
                </span>
                <span className="sr-only">Set</span>
              </>
            }
            actions={
              <Button
                type="button"
                className={ROW_ACTION_CLASS}
                onClick={() => setChangingPassword(true)}
              >
                Change
              </Button>
            }
          />
        )}
        <TwoFactorRow />
        <GatewayTokenRow />
      </RowCard>
      {showPassword && (
        <ChangePasswordDialog
          open={changingPassword}
          onOpenChange={setChangingPassword}
        />
      )}
    </Section>
  );
}

/**
 * Two-factor, on or off, flipped in place. Turning it on runs the
 * enrollment; turning it off asks for the password. It is an enterprise
 * feature: without a license, someone not enrolled has nothing to do here,
 * while someone enrolled keeps the row so they can still turn it off.
 */
function TwoFactorRow() {
  const enterpriseCoreActive = useEnterpriseFeature("core");
  const { data: session, isPending } = useSession();
  const { data: organization } = useOrganization();
  const enabled = !!session?.user?.twoFactorEnabled;
  const mustEnroll = (organization?.requireTwoFactor ?? false) && !enabled;
  const [disabling, setDisabling] = useState(false);
  const [enrolling, setEnrolling] = useState(false);

  if (!enterpriseCoreActive && !enabled) return null;

  return (
    <>
      <CardRow
        label="Two-factor authentication"
        wrap
        value={
          enabled ? (
            <span>On</span>
          ) : mustEnroll ? (
            <span className="text-danger">
              Required by your organization. Turn it on to keep using the
              platform.
            </span>
          ) : (
            <span>Off</span>
          )
        }
        actions={
          <Switch
            aria-label="Two-factor authentication"
            checked={enabled}
            disabled={isPending || disabling || enrolling}
            onCheckedChange={(on) => {
              // Turning it off stays possible when it's required: the
              // account is then asked to enroll again, as the row says.
              if (on) setEnrolling(true);
              else setDisabling(true);
            }}
          />
        }
      />
      <DisableTwoFactorDialog open={disabling} onOpenChange={setDisabling} />
      {/* Mounted only while open, so closing discards the flow and anything
          typed into it. */}
      {enrolling && <EnableTwoFactorDialog onOpenChange={setEnrolling} />}
    </>
  );
}

/**
 * The personal token MCP and A2A clients use to call agents as you: the one
 * the Connect page's snippets embed. It does not reach the platform API
 * (that is API Keys), which the dialog says.
 */
function GatewayTokenRow() {
  const { data: token, isLoading, error } = useUserToken();
  const rotate = useRotateUserToken();
  const [managing, setManaging] = useState(false);
  const highlight = useSearchParams().get("highlight");
  const tokenExists = !!token;

  // `?highlight=personal-token`, from the connection instructions, opens
  // the token once it loads.
  useEffect(() => {
    if (highlight === "personal-token" && tokenExists) setManaging(true);
  }, [highlight, tokenExists]);

  return (
    <>
      <CardRow
        label="Gateway token"
        mono={!!token}
        value={
          isLoading ? (
            <Skeleton className="h-5 w-40" />
          ) : error ? (
            <span className="font-sans text-danger">
              Couldn't load your token. Refresh the page to try again.
            </span>
          ) : token ? (
            <span>{token.tokenStart}…</span>
          ) : (
            <span>Created when you first use it</span>
          )
        }
        actions={
          token && (
            <Button
              type="button"
              className={ROW_ACTION_CLASS}
              onClick={() => setManaging(true)}
            >
              Manage
            </Button>
          )
        }
      />
      {/* The shared token dialog (reveal, copy, rotate), in the app's look
          until it has a kit version. */}
      {token && (
        <TokenManagerDialog
          token={token}
          open={managing}
          onOpenChange={setManaging}
          description="Your personal token for calling Agents you can access through MCP Gateways and A2A. It does not grant access to the platform API."
          fetchTokenValue={async () => {
            const response = await archestraApiSdk.getUserTokenValue();
            return (
              (response.data as { value: string } | undefined)?.value ?? null
            );
          }}
          rotateToken={async () => {
            const result = await rotate.mutateAsync();
            return result?.value ?? null;
          }}
          isRotating={rotate.isPending}
        />
      )}
    </>
  );
}
