"use client";

import Link from "@/components/link";
import { OpenAppaAlertIcon } from "@/components/openappa-icon";
import { SidebarMenuButton, SidebarMenuItem } from "@/components/ui/sidebar";
import {
  useCanEnableGuardrails,
  useGuardrailsDeployment,
} from "@/lib/guardrails-deployment.query";

/**
 * Sidebar warning: the deployment has Guardrails but enforcement is off, so
 * tool calls run unchecked. It links to the Guardrails page, where an
 * administrator turns it on, and only someone who can do that sees it.
 *
 * Nothing renders while enforcement is on. A row that only ever reports that
 * things are fine is a row the reader stops reading, which costs the warning
 * the attention it exists for. Shown where the navigation has no Guardrails
 * row of its own to carry the same warning.
 */
export function GuardrailsDisabledWarning() {
  const query = useGuardrailsDeployment();
  const canEnable = useCanEnableGuardrails();
  if (!canEnable || !query.data || query.isError || query.data.enabled)
    return null;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        asChild
        tooltip="Guardrails enforcement is off"
        className="text-destructive hover:text-destructive"
      >
        <Link href="/openappa">
          <OpenAppaAlertIcon className="size-4 shrink-0" />
          <span className="min-w-0 flex-1 truncate">Enable AI Guardrails</span>
        </Link>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
