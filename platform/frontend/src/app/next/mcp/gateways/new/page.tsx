"use client";

import { useEffect, useState } from "react";
import { AgentForm, type AgentFormFooterState } from "@/components/agent-form";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { EmptyCard } from "@/components/kit/empty-card";
import {
  PAGE_COLUMN_CLASS,
  PageBar,
  PageTitle,
} from "@/components/kit/page-header";
import { SaveBar } from "@/components/kit/save-bar";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import Link from "@/components/link";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useRouter } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import { GATEWAYS_HREF, gatewayHref } from "../_parts/gateway-links";
import { GATEWAY_ICON } from "../_parts/gateway-page";

type FormState = Pick<
  AgentFormFooterState,
  "formId" | "isSaving" | "canSubmit"
>;

/**
 * /next: a new MCP gateway. Every setting the gateway form has is here (name,
 * who can use it, tools, subagents, knowledge, labels, environment, identity
 * provider, headers), created with one button; it opens on Connect after.
 */
export default function NextNewGatewayPage() {
  const router = useRouter();
  const [formState, setFormState] = useState<FormState | null>(null);
  const [dirty, setDirty] = useState(false);
  const [tried, setTried] = useState(false);
  const [created, setCreated] = useState<{ id: string; name: string } | null>(
    null,
  );

  // A create-only role cannot open what it made: it is told the gateway
  // exists rather than sent to a page it cannot read. Decided once the read
  // permission is known.
  const { data: canRead, isPending: readPending } = useHasPermissions({
    mcpGateway: ["read"],
  });
  useEffect(() => {
    if (!created || readPending || !canRead) return;
    router.push(gatewayHref(created.id, "connect"));
  }, [created, readPending, canRead, router]);

  const problem =
    formState && !formState.canSubmit && !formState.isSaving
      ? "Enter a name, and fix anything marked below."
      : null;

  const create = () => {
    setTried(true);
    if (!formState || problem || formState.isSaving) return;
    const form = document.getElementById(
      formState.formId,
    ) as HTMLFormElement | null;
    form?.requestSubmit();
  };

  if (created && !readPending && !canRead) {
    return (
      <>
        <PageBar back={{ label: "MCP Gateways", href: GATEWAYS_HREF }} />
        <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
          <EmptyCard
            icon={GATEWAY_ICON}
            title={`"${created.name}" was created`}
            description="You do not have permission to view it."
            action={
              <Button asChild>
                <Link href={GATEWAYS_HREF}>Back to MCP Gateways</Link>
              </Button>
            }
          />
        </div>
      </>
    );
  }

  return (
    <>
      <PageBar back={{ label: "MCP Gateways", href: GATEWAYS_HREF }} />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8 pb-16")}>
        <UnsavedPageGuard
          changes={dirty && !created ? ["New gateway"] : []}
          onSave={create}
        />
        <PageTitle title="New MCP gateway" />
        <div className="pt-12">
          <Card>
            <AgentForm
              agentType="mcp_gateway"
              defaultIconType="mcp_gateway"
              sections={["configuration", "tools", "advanced"]}
              onDirtyChange={setDirty}
              onCreated={(record) => {
                setDirty(false);
                setCreated(record);
              }}
              footer={(state) => (
                <FormStateBridge state={state} onChange={setFormState} />
              )}
            />
          </Card>
        </div>
        <SaveBar
          create={{ label: "Create gateway", cancelHref: GATEWAYS_HREF }}
          problem={tried ? problem : null}
          saving={formState?.isSaving || !!created}
          onSave={create}
        />
      </div>
    </>
  );
}

/** Renders nothing; hands the form's save state to the page's bar. */
function FormStateBridge({
  state,
  onChange,
}: {
  state: AgentFormFooterState;
  onChange: (state: FormState) => void;
}) {
  const { formId, isSaving, canSubmit } = state;
  useEffect(() => {
    onChange({ formId, isSaving, canSubmit });
  }, [formId, isSaving, canSubmit, onChange]);
  return null;
}
